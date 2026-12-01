using System.Net;
using System.Text.Json;
using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Http;
using Microsoft.Extensions.Logging;
using VettingChat.TokenFunction.Core;

namespace VettingChat.TokenFunction;

/// <summary>
/// POST /api/token — called by the chat widget when a chat opens.
///
/// Its only job: swap a Copilot Studio Direct Line secret (kept here, never in the browser) for a
/// short-lived chat token, choosing the public, client or candidate chatbot from the visitor's
/// verified portal login. It reads no candidate or client data and passes none to the chatbot.
///
/// GET /api/health — shows whether the settings are complete (setting names only, no values).
///
/// Anonymous on purpose: the widget runs in the visitor's browser, so a function key would be
/// public anyway. Protection comes from the allowed-origins list, the rate limit and the fact that
/// the token only lets someone chat with the agent.
/// </summary>
public sealed class TokenFunction(
    TokenSettings settings,
    IdentityResolver identity,
    DirectLineClient directLine,
    CorsPolicy cors,
    RateLimiter rateLimiter,
    ILogger<TokenFunction> log)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    [Function("Token")]
    public async Task<HttpResponseData> Token(
        [HttpTrigger(AuthorizationLevel.Anonymous, "post", "options", Route = "token")] HttpRequestData req,
        CancellationToken ct)
    {
        var origin = Header(req, "Origin");
        if (!cors.IsAllowed(origin))
        {
            log.LogWarning("Refused chat token request from origin {Origin}", origin);
            return await Error(req, origin: null, HttpStatusCode.Forbidden, "This website is not allowed to start a chat");
        }

        if (req.Method.Equals("OPTIONS", StringComparison.OrdinalIgnoreCase))
        {
            var preflight = req.CreateResponse(HttpStatusCode.NoContent);
            AddCorsHeaders(preflight, origin);
            preflight.Headers.Add("Access-Control-Allow-Methods", "POST");
            preflight.Headers.Add("Access-Control-Allow-Headers", "Content-Type, Authorization");
            preflight.Headers.Add("Access-Control-Max-Age", "600");
            return preflight;
        }

        if (!rateLimiter.TryAcquire(ClientIp.FromForwardedFor(Header(req, "X-Forwarded-For"))))
            return await Error(req, origin, HttpStatusCode.TooManyRequests, "Too many requests, please try again shortly");

        if (settings.IsFatal)
        {
            log.LogError("Chat token service is misconfigured: {Problems}", string.Join(" ", settings.Problems));
            return await Error(req, origin, HttpStatusCode.ServiceUnavailable, "Chat is not available right now");
        }

        var who = await identity.ResolveAsync(Header(req, "Authorization"), ct);
        switch (who.Outcome)
        {
            case IdentityOutcome.InvalidToken:
                log.LogInformation("Rejected portal login token: {Reason}", who.Detail);
                return await Error(req, origin, HttpStatusCode.Unauthorized, "Invalid portal token");
            case IdentityOutcome.PortalNotConfigured:
                log.LogError("A portal login token was sent but PORTAL_SIGNING_KEY / PORTAL_PUBLIC_KEY / PORTAL_JWKS_URL is not set");
                return await Error(req, origin, HttpStatusCode.ServiceUnavailable, "Chat is not available right now");
            case IdentityOutcome.PortalKeysUnavailable:
                log.LogError("Portal signing keys unavailable: {Detail}", who.Detail);
                return await Error(req, origin, HttpStatusCode.ServiceUnavailable, "Chat is not available right now");
        }

        if (!settings.DirectLineSecrets.TryGetValue(who.Audience, out var secret))
        {
            log.LogError("No Direct Line secret set for the {Audience} chatbot", who.Audience.ToWire());
            return await Error(req, origin, HttpStatusCode.ServiceUnavailable, "Chat is not available right now");
        }

        string token;
        try
        {
            token = await directLine.GenerateTokenAsync(settings.DirectLineDomain, secret, who.UserId, ct);
        }
        catch (Exception e) when (e is DirectLineException or HttpRequestException or TaskCanceledException)
        {
            log.LogError(e, "Direct Line token generation failed for the {Audience} chatbot", who.Audience.ToWire());
            return await Error(req, origin, HttpStatusCode.BadGateway, "Could not start conversation");
        }

        log.LogInformation(
            "Chat token issued: chatbot={Audience} authenticated={Authenticated} role={Role}",
            who.Audience.ToWire(), who.Authenticated, who.Role ?? "(none)");

        // Same response shape as server/token-server.js, which the widget already understands.
        return await JsonResponse(req, origin, HttpStatusCode.OK, new
        {
            token,
            domain = settings.DirectLineDomain,
            userId = who.UserId,
            audience = who.Audience.ToWire(),
            authenticated = who.Authenticated,
            webSocket = true,
        });
    }

    [Function("Health")]
    public async Task<HttpResponseData> Health(
        [HttpTrigger(AuthorizationLevel.Anonymous, "get", Route = "health")] HttpRequestData req)
    {
        return await JsonResponse(req, origin: null, HttpStatusCode.OK, new
        {
            ok = !settings.IsFatal && settings.Problems.Count == 0,
            chatbots = settings.DirectLineSecrets.Keys.Select(a => a.ToWire()).OrderBy(a => a),
            portalLoginCheck = !settings.Portal.IsConfigured && settings.DevTestLogins
                ? "dev test logins only"
                : settings.Portal.Method,
            problems = settings.Problems,
        });
    }

    private static string? Header(HttpRequestData req, string name) =>
        req.Headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;

    private static void AddCorsHeaders(HttpResponseData res, string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin)) return;
        res.Headers.Add("Access-Control-Allow-Origin", origin);
        res.Headers.Add("Vary", "Origin");
    }

    private static Task<HttpResponseData> Error(HttpRequestData req, string? origin, HttpStatusCode status, string message) =>
        JsonResponse(req, origin, status, new { error = message });

    private static async Task<HttpResponseData> JsonResponse(HttpRequestData req, string? origin, HttpStatusCode status, object body)
    {
        var res = req.CreateResponse(status);
        AddCorsHeaders(res, origin);
        res.Headers.Add("Content-Type", "application/json; charset=utf-8");
        res.Headers.Add("Cache-Control", "no-store");
        await res.WriteStringAsync(JsonSerializer.Serialize(body, Json));
        return res;
    }
}
