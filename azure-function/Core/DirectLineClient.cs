using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

namespace VettingChat.TokenFunction.Core;

public sealed class DirectLineException(string message) : Exception(message);

/// <summary>Swaps a Direct Line secret for a short-lived conversation token bound to one user id.</summary>
public sealed class DirectLineClient(HttpClient http)
{
    public async Task<string> GenerateTokenAsync(string domain, string secret, string userId, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"{domain}/tokens/generate")
        {
            Content = JsonContent.Create(new { user = new { id = userId } }),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", secret);

        using var response = await http.SendAsync(request, ct);
        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadAsStringAsync(ct);
            throw new DirectLineException(
                $"Direct Line returned {(int)response.StatusCode}: {Truncate(body, 300)}");
        }

        var result = await response.Content.ReadFromJsonAsync<TokenResult>(ct);
        return string.IsNullOrEmpty(result?.Token)
            ? throw new DirectLineException("Direct Line response had no token")
            : result.Token;
    }

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..max] + "…";

    private sealed record TokenResult([property: JsonPropertyName("token")] string? Token);
}
