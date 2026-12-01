using System.Collections.Concurrent;
using System.Net;

namespace VettingChat.TokenFunction.Core;

/// <summary>
/// Simple per-IP limit on new chats (default 20 a minute). It is in memory, so each Function App
/// instance counts separately; that is enough to stop casual abuse of the chat agents.
/// </summary>
public sealed class RateLimiter
{
    private const int CleanupThreshold = 10_000;
    private readonly int _limit;
    private readonly TimeSpan _window;
    private readonly Func<DateTimeOffset> _now;
    private readonly ConcurrentDictionary<string, Queue<DateTimeOffset>> _hits = new();

    public RateLimiter(int limit, TimeSpan window, Func<DateTimeOffset>? now = null)
    {
        _limit = limit;
        _window = window;
        _now = now ?? (() => DateTimeOffset.UtcNow);
    }

    public bool TryAcquire(string key)
    {
        var now = _now();
        if (_hits.Count > CleanupThreshold) RemoveIdle(now);

        var queue = _hits.GetOrAdd(key, _ => new Queue<DateTimeOffset>());
        lock (queue)
        {
            while (queue.Count > 0 && now - queue.Peek() >= _window) queue.Dequeue();
            if (queue.Count >= _limit) return false;
            queue.Enqueue(now);
            return true;
        }
    }

    private void RemoveIdle(DateTimeOffset now)
    {
        foreach (var (key, queue) in _hits)
        {
            lock (queue)
            {
                if (queue.Count == 0 || now - queue.Last() >= _window) _hits.TryRemove(key, out _);
            }
        }
    }
}

public static class ClientIp
{
    /// <summary>
    /// The caller's IP from X-Forwarded-For, which Azure's front end sets. Azure includes the port
    /// ("203.0.113.7:51234", "[2001:db8::1]:51234"), so it is removed. Returns "unknown" if absent.
    /// </summary>
    public static string FromForwardedFor(string? header)
    {
        var first = header?.Split(',')[0].Trim();
        if (string.IsNullOrEmpty(first)) return "unknown";
        if (IPEndPoint.TryParse(first, out var endpoint)) return endpoint.Address.ToString();
        return IPAddress.TryParse(first, out var address) ? address.ToString() : "unknown";
    }
}
