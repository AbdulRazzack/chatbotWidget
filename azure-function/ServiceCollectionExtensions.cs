using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using VettingChat.TokenFunction.Auth;
using VettingChat.TokenFunction.Core;

namespace VettingChat.TokenFunction;

public static class ServiceCollectionExtensions
{
    /// <summary>
    /// Registers everything the chatbot token functions need. Settings come from the Function
    /// App's application settings (see README.md). Safe to add to an existing Function App: it
    /// registers no shared types such as a plain HttpClient.
    /// </summary>
    public static IServiceCollection AddVettingChatTokenService(this IServiceCollection services, IConfiguration configuration)
    {
        var settings = TokenSettings.Load(name => configuration[name]);

        // One long-lived HttpClient for Direct Line and the portal's JWKS. PooledConnectionLifetime
        // makes it pick up DNS changes, which is the reason IHttpClientFactory is usually used.
        var http = new HttpClient(new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(5) })
        {
            Timeout = TimeSpan.FromSeconds(10),
        };

        services.AddSingleton(settings);
        services.AddSingleton(new CorsPolicy(settings.AllowedOrigins, allowLocalhost: settings.DevTestLogins));
        services.AddSingleton(new RateLimiter(settings.RateLimitPerMinute, TimeSpan.FromMinutes(1)));
        services.AddSingleton(new DirectLineClient(http));
        services.AddSingleton<IPortalTokenValidator>(new PortalTokenValidator(settings.Portal, http));
        services.AddSingleton<IdentityResolver>();
        return services;
    }
}
