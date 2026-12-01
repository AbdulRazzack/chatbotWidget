using System.Text;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using VettingChat.TokenFunction.Core;

namespace VettingChat.TokenFunction.Auth;

/// <summary>
/// Validates the portal's `accessToken` JWT: signature, expiry and (if configured) issuer and
/// audience. Supports a shared signing key (HS256/384/512), a PEM public key or certificate, or a
/// JWKS URL (RSA/ECDSA). Returns only the role claim values.
/// </summary>
public sealed class PortalTokenValidator : IPortalTokenValidator
{
    private static readonly string[] SymmetricAlgorithms = ["HS256", "HS384", "HS512"];
    private static readonly string[] AsymmetricAlgorithms =
        ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];

    private static readonly TimeSpan JwksCacheFor = TimeSpan.FromHours(1);
    private static readonly TimeSpan JwksMinRefreshInterval = TimeSpan.FromMinutes(5);

    private readonly PortalTokenSettings _settings;
    private readonly HttpClient _http;
    private readonly JsonWebTokenHandler _handler = new() { MapInboundClaims = false };
    private readonly SymmetricSecurityKey? _symmetricKey;
    private readonly SecurityKey? _publicKey;

    private readonly SemaphoreSlim _jwksLock = new(1, 1);
    private IList<SecurityKey>? _jwksKeys;
    private DateTimeOffset _jwksFetchedAt = DateTimeOffset.MinValue;

    public PortalTokenValidator(PortalTokenSettings settings, HttpClient http)
    {
        _settings = settings;
        _http = http;
        if (settings.SigningKey is { } key)
        {
            // An invalid base64 key is reported by TokenSettings (and blocks token issuing), so
            // don't throw here and stop the whole Function App from starting.
            var bytes = settings.SigningKeyIsBase64 ? TryFromBase64(key) : Encoding.UTF8.GetBytes(key);
            if (bytes is { Length: > 0 }) _symmetricKey = new SymmetricSecurityKey(bytes);
        }
        else if (settings.PublicKeyPem is { } pem)
        {
            _publicKey = PemPublicKey.TryLoad(pem) switch
            {
                System.Security.Cryptography.RSA rsa => new RsaSecurityKey(rsa),
                System.Security.Cryptography.ECDsa ecdsa => new ECDsaSecurityKey(ecdsa),
                System.Security.Cryptography.X509Certificates.X509Certificate2 cert => new X509SecurityKey(cert),
                _ => null, // reported by TokenSettings
            };
        }
    }

    private static byte[]? TryFromBase64(string value)
    {
        var buffer = new byte[value.Length];
        return Convert.TryFromBase64String(value, buffer, out var written) ? buffer[..written] : null;
    }

    public async Task<IReadOnlyList<string>> ValidateAndGetRolesAsync(string token, CancellationToken ct)
    {
        var result = await ValidateAsync(token, forceKeyRefresh: false, ct);

        // The portal may have rotated its keys since we cached them: refetch once and retry.
        if (!result.IsValid && result.Exception is SecurityTokenSignatureKeyNotFoundException && _settings.JwksUrl is not null)
            result = await ValidateAsync(token, forceKeyRefresh: true, ct);

        // IdentityModel hides personal data in its messages by default, so these are safe to log.
        if (!result.IsValid)
            throw new PortalTokenException(result.Exception is { } e ? $"{e.GetType().Name}: {e.Message}" : "Token is not valid");

        return result.ClaimsIdentity
            .FindAll(c => c.Type == _settings.RoleClaim)
            .Select(c => c.Value)
            .ToList();
    }

    private async Task<TokenValidationResult> ValidateAsync(string token, bool forceKeyRefresh, CancellationToken ct)
    {
        IList<SecurityKey> keys =
            _symmetricKey is not null ? [_symmetricKey]
            : _publicKey is not null ? [_publicKey]
            : await GetJwksKeysAsync(forceKeyRefresh, ct);

        var parameters = new TokenValidationParameters
        {
            IssuerSigningKeys = keys,
            ValidateIssuerSigningKey = true,
            RequireSignedTokens = true,
            // Pin the algorithm family to the key type, so a token can't pick a weaker scheme.
            ValidAlgorithms = _symmetricKey is not null ? SymmetricAlgorithms : AsymmetricAlgorithms,
            ValidateLifetime = true,
            RequireExpirationTime = true,
            ClockSkew = TimeSpan.FromMinutes(2),
            ValidateIssuer = _settings.Issuer is not null,
            ValidIssuer = _settings.Issuer,
            ValidateAudience = _settings.Audience is not null,
            ValidAudience = _settings.Audience,
        };

        return await _handler.ValidateTokenAsync(token, parameters);
    }

    private async Task<IList<SecurityKey>> GetJwksKeysAsync(bool forceRefresh, CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow;
        if (_jwksKeys is not null && !NeedsRefresh(now, forceRefresh)) return _jwksKeys;

        await _jwksLock.WaitAsync(ct);
        try
        {
            if (_jwksKeys is not null && !NeedsRefresh(now, forceRefresh)) return _jwksKeys;
            try
            {
                var json = await _http.GetStringAsync(_settings.JwksUrl, ct);
                var keys = new JsonWebKeySet(json).GetSigningKeys();
                if (keys.Count == 0) throw new InvalidOperationException("The JWKS contained no usable signing keys");
                _jwksKeys = keys;
                _jwksFetchedAt = now;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                // Keep using the keys we already have rather than locking everyone out.
                if (_jwksKeys is not null) return _jwksKeys;
                throw new PortalKeysUnavailableException("Could not fetch the portal's signing keys (PORTAL_JWKS_URL)", e);
            }
            return _jwksKeys;
        }
        finally
        {
            _jwksLock.Release();
        }
    }

    private bool NeedsRefresh(DateTimeOffset now, bool force) =>
        force ? now - _jwksFetchedAt >= JwksMinRefreshInterval : now - _jwksFetchedAt >= JwksCacheFor;
}
