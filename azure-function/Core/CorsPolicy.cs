namespace VettingChat.TokenFunction.Core;

/// <summary>Which websites may call the token endpoint from a browser.</summary>
public sealed class CorsPolicy
{
    private readonly HashSet<string> _allowed;
    private readonly bool _allowLocalhost;

    public CorsPolicy(IEnumerable<string> allowedOrigins, bool allowLocalhost)
    {
        _allowed = new HashSet<string>(allowedOrigins.Select(o => o.Trim().TrimEnd('/')), StringComparer.OrdinalIgnoreCase);
        _allowLocalhost = allowLocalhost;
    }

    /// <summary>
    /// Requests with no Origin header (server-to-server, curl, health probes) are not browser
    /// requests and are allowed through; every browser includes Origin on a cross-site POST.
    /// </summary>
    public bool IsAllowed(string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin)) return true;
        origin = origin.Trim().TrimEnd('/');
        if (_allowed.Contains(origin)) return true;
        return _allowLocalhost
            && Uri.TryCreate(origin, UriKind.Absolute, out var uri)
            && uri.Scheme == Uri.UriSchemeHttp
            && uri.IsLoopback;
    }
}
