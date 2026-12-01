namespace VettingChat.TokenFunction.Core;

/// <summary>Portal login (JWT) checking. Set exactly one of SigningKey, PublicKeyPem or JwksUrl.</summary>
public sealed record PortalTokenSettings(
    string? SigningKey,
    bool SigningKeyIsBase64,
    string? PublicKeyPem,
    string? JwksUrl,
    string? Issuer,
    string? Audience,
    string RoleClaim)
{
    public bool IsConfigured => SigningKey is not null || PublicKeyPem is not null || JwksUrl is not null;

    /// <summary>Which way the portal token is checked, for the health endpoint.</summary>
    public string Method =>
        SigningKey is not null ? "shared signing key"
        : PublicKeyPem is not null ? "public key"
        : JwksUrl is not null ? "JWKS URL"
        : "not set up";
}

/// <summary>
/// All settings, read from the Function App's application settings (environment variables).
/// Loading never throws: anything wrong is listed in <see cref="Problems"/>, which the
/// /api/health endpoint shows so whoever sets this up can see what is missing.
/// </summary>
public sealed class TokenSettings
{
    public const string DefaultDirectLineDomain = "https://europe.directline.botframework.com/v3/directline";
    public const string DefaultCandidateRoles = "Candidate";

    public required string DirectLineDomain { get; init; }
    public required IReadOnlyDictionary<Audience, string> DirectLineSecrets { get; init; }
    public required IReadOnlyList<string> AllowedOrigins { get; init; }
    public required PortalTokenSettings Portal { get; init; }
    public required RoleMap Roles { get; init; }
    public required int RateLimitPerMinute { get; init; }

    /// <summary>LOCAL TESTING ONLY: accept "dev-token-client" / "dev-token-candidate" and localhost origins.</summary>
    public required bool DevTestLogins { get; init; }

    /// <summary>Setup problems, by setting name only (never values).</summary>
    public required IReadOnlyList<string> Problems { get; init; }

    /// <summary>True if a problem means no chat token should be issued at all.</summary>
    public required bool IsFatal { get; init; }

    public static TokenSettings Load(Func<string, string?> get)
    {
        string? Read(string name)
        {
            var value = get(name)?.Trim();
            return string.IsNullOrEmpty(value) ? null : value;
        }

        var problems = new List<string>();
        var fatal = false;

        var domain = (Read("DIRECTLINE_DOMAIN") ?? DefaultDirectLineDomain).TrimEnd('/');
        if (!IsHttpsUrl(domain))
        {
            problems.Add("DIRECTLINE_DOMAIN must be an https:// URL.");
            fatal = true;
        }

        var secrets = new Dictionary<Audience, string>();
        foreach (var audience in Enum.GetValues<Audience>())
        {
            var name = $"DIRECTLINE_SECRET_{audience.ToWire().ToUpperInvariant()}";
            var secret = Read(name);
            if (secret is null) problems.Add($"{name} is not set, so the {audience.ToWire()} chatbot can't start.");
            else secrets[audience] = secret;
        }

        var devTestLogins = string.Equals(Read("DEV_TEST_LOGINS"), "true", StringComparison.OrdinalIgnoreCase);

        var origins = SplitList(Read("ALLOWED_ORIGINS")).Select(o => o.TrimEnd('/')).ToList();
        if (origins.Count == 0 && !devTestLogins)
            problems.Add("ALLOWED_ORIGINS is not set, so no website can start a chat.");

        var portal = new PortalTokenSettings(
            SigningKey: Read("PORTAL_SIGNING_KEY"),
            SigningKeyIsBase64: string.Equals(Read("PORTAL_SIGNING_KEY_BASE64"), "true", StringComparison.OrdinalIgnoreCase),
            PublicKeyPem: Read("PORTAL_PUBLIC_KEY"),
            JwksUrl: Read("PORTAL_JWKS_URL"),
            Issuer: Read("PORTAL_ISSUER"),
            Audience: Read("PORTAL_AUDIENCE"),
            RoleClaim: Read("PORTAL_ROLE_CLAIM") ?? "LoginRole");

        var keySources = new[] { portal.SigningKey, portal.PublicKeyPem, portal.JwksUrl }.Count(v => v is not null);
        if (keySources > 1)
        {
            problems.Add("Set only one of PORTAL_SIGNING_KEY, PORTAL_PUBLIC_KEY or PORTAL_JWKS_URL.");
            fatal = true;
        }
        if (portal.PublicKeyPem is not null && PemPublicKey.TryLoad(portal.PublicKeyPem) is null)
        {
            problems.Add("PORTAL_PUBLIC_KEY is not a readable PEM public key or certificate.");
            fatal = true;
        }
        if (portal.SigningKey is not null && !portal.SigningKeyIsBase64 && System.Text.Encoding.UTF8.GetByteCount(portal.SigningKey) < 32)
            problems.Add("PORTAL_SIGNING_KEY is shorter than 32 bytes; HS256 keys must be at least 256 bits, so tokens will be rejected.");
        if (portal.IsConfigured && (portal.Issuer is null || portal.Audience is null))
            problems.Add("PORTAL_ISSUER / PORTAL_AUDIENCE not set: set them to the token's iss and aud values so tokens from other systems are rejected.");
        if (portal.JwksUrl is not null && !IsHttpsUrl(portal.JwksUrl))
        {
            problems.Add("PORTAL_JWKS_URL must be an https:// URL.");
            fatal = true;
        }
        if (portal.SigningKey is not null && portal.SigningKeyIsBase64 && !IsBase64(portal.SigningKey))
        {
            problems.Add("PORTAL_SIGNING_KEY_BASE64 is true but PORTAL_SIGNING_KEY is not valid base64.");
            fatal = true;
        }
        if (!portal.IsConfigured && !devTestLogins)
            problems.Add("Portal login checking is not set up (PORTAL_SIGNING_KEY, PORTAL_PUBLIC_KEY or PORTAL_JWKS_URL), so logged-in clients and candidates can't be recognised.");
        if (devTestLogins && portal.IsConfigured)
        {
            problems.Add("DEV_TEST_LOGINS must not be used together with real portal login settings.");
            fatal = true;
        }

        var roles = new RoleMap(SplitList(Read("CANDIDATE_ROLES") ?? DefaultCandidateRoles));
        if (roles.CandidateRoles.Count == 0)
        {
            problems.Add("CANDIDATE_ROLES is empty, so candidates would get the client chatbot.");
            fatal = true;
        }

        var rateLimit = 20;
        var rateText = Read("RATE_LIMIT_PER_MINUTE");
        if (rateText is not null && (!int.TryParse(rateText, out rateLimit) || rateLimit < 1))
        {
            problems.Add("RATE_LIMIT_PER_MINUTE must be a whole number of 1 or more.");
            rateLimit = 20;
        }

        if (devTestLogins) problems.Add("DEV_TEST_LOGINS is on: fake test logins are accepted. Never use this on staging or live.");

        return new TokenSettings
        {
            DirectLineDomain = domain,
            DirectLineSecrets = secrets,
            AllowedOrigins = origins,
            Portal = portal,
            Roles = roles,
            RateLimitPerMinute = rateLimit,
            DevTestLogins = devTestLogins,
            Problems = problems,
            IsFatal = fatal,
        };
    }

    private static IEnumerable<string> SplitList(string? value) =>
        (value ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    private static bool IsHttpsUrl(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps;

    private static bool IsBase64(string value) =>
        Convert.TryFromBase64String(value, new byte[value.Length], out _);
}
