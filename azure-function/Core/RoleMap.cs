namespace VettingChat.TokenFunction.Core;

/// <summary>
/// Picks the chatbot for a logged-in portal user from their LoginRole values. Candidate roles get
/// the candidate chatbot; every other role (Standard User, Customer Admin, System Admin, …) gets the
/// client chatbot, as agreed with VETTING. Matching ignores case and surrounding spaces.
/// </summary>
public sealed class RoleMap
{
    private readonly HashSet<string> _candidateRoles;

    public RoleMap(IEnumerable<string> candidateRoles)
    {
        _candidateRoles = new HashSet<string>(
            candidateRoles.Select(r => r.Trim()).Where(r => r.Length > 0),
            StringComparer.OrdinalIgnoreCase);
    }

    public IReadOnlyCollection<string> CandidateRoles => _candidateRoles;

    public Audience Map(IEnumerable<string> roles) =>
        roles.Any(r => _candidateRoles.Contains(r.Trim())) ? Audience.Candidate : Audience.Client;
}
