namespace VettingChat.TokenFunction.Core;

/// <summary>Which of the three Copilot Studio front agents a visitor is connected to.</summary>
public enum Audience
{
    Public,
    Client,
    Candidate,
}

public static class AudienceExtensions
{
    /// <summary>The value the widget expects in the token response ("public" | "client" | "candidate").</summary>
    public static string ToWire(this Audience audience) => audience switch
    {
        Audience.Public => "public",
        Audience.Client => "client",
        Audience.Candidate => "candidate",
        _ => throw new ArgumentOutOfRangeException(nameof(audience)),
    };
}
