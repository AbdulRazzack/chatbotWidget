namespace VettingChat.TokenFunction.Core;

/// <summary>Checks a portal login token and returns the roles it carries.</summary>
public interface IPortalTokenValidator
{
    /// <exception cref="PortalTokenException">The token is invalid, expired or wrongly signed.</exception>
    /// <exception cref="PortalKeysUnavailableException">The portal's signing keys couldn't be fetched.</exception>
    Task<IReadOnlyList<string>> ValidateAndGetRolesAsync(string token, CancellationToken ct);
}

public sealed class PortalTokenException(string reason) : Exception(reason);

public sealed class PortalKeysUnavailableException(string message, Exception? inner = null) : Exception(message, inner);

public enum IdentityOutcome
{
    Ok,
    InvalidToken,
    PortalNotConfigured,
    PortalKeysUnavailable,
}

/// <param name="Role">The portal role, for logs only. Never sent to the agent.</param>
public sealed record IdentityResult(
    IdentityOutcome Outcome,
    Audience Audience = Audience.Public,
    string UserId = "",
    bool Authenticated = false,
    string? Role = null,
    string? Detail = null);

/// <summary>
/// Decides which chatbot a visitor gets.
/// <list type="bullet">
/// <item>No login token: public chatbot.</item>
/// <item>Valid token with LoginRole "Candidate": candidate chatbot.</item>
/// <item>Valid token with any other role (Standard User, System Admin, …): client chatbot.</item>
/// <item>Invalid or expired token: refused (the widget shows "couldn't connect").</item>
/// </list>
/// Only the chatbot choice is used. The token itself, the user's email and any other claim are
/// never passed to Copilot Studio, so the agents can't look anyone up.
/// </summary>
public sealed class IdentityResolver(TokenSettings settings, IPortalTokenValidator validator)
{
    public const string DevTokenPrefix = "dev-token-";

    public async Task<IdentityResult> ResolveAsync(string? authorizationHeader, CancellationToken ct)
    {
        var token = ExtractBearer(authorizationHeader);
        if (token is null) return Visitor(Audience.Public, authenticated: false);

        if (settings.DevTestLogins)
        {
            if (token == DevTokenPrefix + "client") return Visitor(Audience.Client, authenticated: true, role: "dev-test");
            if (token == DevTokenPrefix + "candidate") return Visitor(Audience.Candidate, authenticated: true, role: "dev-test");
        }

        if (!settings.Portal.IsConfigured) return new IdentityResult(IdentityOutcome.PortalNotConfigured);

        IReadOnlyList<string> roles;
        try
        {
            roles = await validator.ValidateAndGetRolesAsync(token, ct);
        }
        catch (PortalTokenException e)
        {
            return new IdentityResult(IdentityOutcome.InvalidToken, Detail: e.Message);
        }
        catch (PortalKeysUnavailableException e)
        {
            return new IdentityResult(IdentityOutcome.PortalKeysUnavailable, Detail: e.Message);
        }

        var role = roles.Count == 0 ? "(none)" : string.Join("|", roles);
        return Visitor(settings.Roles.Map(roles), authenticated: true, role);
    }

    /// <summary>
    /// A fresh random Direct Line user id per chat. Direct Line requires the "dl_" prefix when web
    /// channel security is on. Random (not derived from the email) so nothing identifies the person.
    /// </summary>
    public static string NewUserId(Audience audience) => $"dl_{audience.ToWire()}_{Guid.NewGuid():N}";

    public static string? ExtractBearer(string? header)
    {
        if (string.IsNullOrWhiteSpace(header)) return null;
        header = header.Trim();
        const string prefix = "Bearer ";
        if (!header.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return null;
        var token = header[prefix.Length..].Trim().Trim('"');
        return token.Length == 0 || token is "null" or "undefined" ? null : token;
    }

    private static IdentityResult Visitor(Audience audience, bool authenticated, string? role = null) =>
        new(IdentityOutcome.Ok, audience, NewUserId(audience), authenticated, role);
}
