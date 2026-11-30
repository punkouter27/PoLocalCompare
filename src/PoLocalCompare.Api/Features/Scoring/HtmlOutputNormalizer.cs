using PoLocalCompare.Shared.Analysis;

namespace PoLocalCompare.Api.Features.Scoring;

/// <summary>
/// Persist-time normalization of a model's raw output. One implementation, shared with the
/// client's preview (<see cref="HtmlPreview"/>), so what is stored and what is shown agree.
/// </summary>
public static class HtmlOutputNormalizer
{
    public static string Normalize(string? raw) => HtmlPreview.Normalize(raw);
}
