using System.Text.RegularExpressions;

namespace PoLocalCompare.Shared.Analysis;

/// <summary>
/// Normalization of a model's raw output into something an iframe can render.
/// </summary>
/// <remarks>
/// The preview, the structural scorecard and the source diff all have to agree on which text
/// they are talking about — a stray markdown fence otherwise shifts every line of the diff and
/// makes two near-identical outputs look wholly different. The API's persist-time
/// <c>HtmlOutputNormalizer</c> delegates here so the two can never drift apart; the client
/// calls it on the stored raw output, which "View Source" still shows untouched.
/// </remarks>
public static class HtmlPreview
{
    private static readonly Regex WholeFencePattern = new(
        @"^\s*```(?:html)?\s*(?<body>[\s\S]*?)\s*```\s*$",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly Regex FirstFencePattern = new(
        @"```(?:html)?\s*(?<body>[\s\S]*?)\s*```",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // An opening fence that never closes: a small browser model that loops until max_tokens
    // starts with ```html and is cut off before it writes the closing fence, so the iframe
    // rendered a literal "```html" above the page (seen live 2026-11-30, Qwen2.5 0.5B).
    private static readonly Regex UnclosedFencePattern = new(
        @"^[^`]*```[a-z]*[^\S\n]*\n(?<body>[\s\S]*)$",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // A reasoning model's scratchpad. Qwen3 on WebLLM emits one (an empty one even with
    // thinking switched off), and rendered in the preview it is a paragraph of plain text
    // above the page.
    private static readonly Regex ThinkBlockPattern = new(
        @"^\s*<think>[\s\S]*?</think>",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // Where a whole document starts. Text before it that holds no markup at all ("HTML:",
    // "Here is the page:") is chatter the iframe would otherwise print in body-default 2em.
    private static readonly Regex DocumentStartPattern = new(
        @"<!doctype\s|<html[\s>]",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    public static bool ContainsFence(string? raw) =>
        raw?.Contains("```", StringComparison.Ordinal) == true;

    /// <summary>
    /// Strips a reasoning block, a wrapping (or unclosed) markdown fence and any prose ahead of
    /// the document. Returns the input trimmed when there is nothing to strip.
    /// </summary>
    public static string Normalize(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;

        var trimmed = ThinkBlockPattern.Replace(raw, string.Empty).Trim();
        return DropLeadingProse(StripFence(trimmed));
    }

    private static string StripFence(string text)
    {
        var whole = WholeFencePattern.Match(text);
        if (whole.Success)
        {
            var body = whole.Groups["body"].Value.Trim();
            if (!string.IsNullOrWhiteSpace(body)) return body;
        }

        var first = FirstFencePattern.Match(text);
        if (first.Success)
        {
            var body = first.Groups["body"].Value.Trim();
            if (!string.IsNullOrWhiteSpace(body)) return body;
        }

        var unclosed = UnclosedFencePattern.Match(text);
        if (unclosed.Success)
        {
            var body = unclosed.Groups["body"].Value.Trim();
            if (!string.IsNullOrWhiteSpace(body)) return body;
        }

        return text;
    }

    private static string DropLeadingProse(string text)
    {
        var start = DocumentStartPattern.Match(text);
        if (!start.Success || start.Index == 0) return text;
        return text.AsSpan(0, start.Index).Contains('<') ? text : text[start.Index..];
    }
}
