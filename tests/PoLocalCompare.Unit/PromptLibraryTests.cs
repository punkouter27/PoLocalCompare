using PoLocalCompare.Api.Features.Duels;
using PoLocalCompare.Shared.Analysis;
using PoLocalCompare.Shared.Prompts;

namespace PoLocalCompare.Unit;

/// <summary>
/// The library feeds the Compare page and the tournament shortlist, so a malformed entry is a
/// rejected duel at run time rather than as a compile error. These pin the shape every prompt
/// has to satisfy to be startable at all.
/// </summary>
public class PromptLibraryTests
{
    [Fact]
    public void All_SatisfyTheShapeEveryPromptMustHave()
    {
        // One pass over the catalog, three kinds of invariant. They were three facts asserting
        // the same "every entry must satisfy X" over the same collection; keeping them together
        // means a new entry that violates two of them is one failure to read, not two.
        var ids = PromptLibrary.All.Select(p => p.Id).ToList();
        Assert.Equal(ids.Count, ids.Distinct(StringComparer.Ordinal).Count());

        Assert.All(PromptLibrary.All, prompt =>
        {
            // Identity — the picker keys off Id and renders Title/Category.
            Assert.False(string.IsNullOrWhiteSpace(prompt.Title));
            Assert.False(string.IsNullOrWhiteSpace(prompt.Category));

            // CommenceDuelHandler rejects anything outside this range, so a library entry that
            // violates it would be a button that always fails.
            Assert.InRange(
                prompt.Text.Length,
                CommenceDuelCommand.MinPromptLength,
                CommenceDuelCommand.MaxPromptLength);

            // The sandbox has no same-origin access, so anything split across files renders
            // blank and the model looks worse than it is.
            Assert.Contains("self-contained single HTML file", prompt.Text, StringComparison.OrdinalIgnoreCase);
        });
    }

    [Fact]
    public void SelfRunning_IsANonEmptySubsetOfAll()
    {
        Assert.NotEmpty(PromptLibrary.SelfRunning);
        Assert.All(PromptLibrary.SelfRunning, prompt => Assert.Contains(prompt, PromptLibrary.All));
        Assert.All(PromptLibrary.SelfRunning, prompt => Assert.True(prompt.SelfRunning));
    }

    [Fact]
    public void ById_ReturnsTheMatchingPromptAndNullForAnUnknownId()
    {
        var expected = PromptLibrary.All[0];

        Assert.Equal(expected, PromptLibrary.ById(expected.Id));
        Assert.Null(PromptLibrary.ById("no-such-prompt"));
    }
}

/// <summary>
/// The preview, the scorecard and the diff all read the same normalized text — if they
/// disagreed, a stray fence would shift every line of the diff.
/// </summary>
public class HtmlPreviewTests
{
    [Fact]
    public void Normalize_StripsFencesAndChatterTheIframeWouldPrint()
    {
        Assert.Equal("<div>x</div>", HtmlPreview.Normalize("```html\n<div>x</div>\n```"));

        // A browser model cut off at max_tokens never closes its fence (live 2026-11-30).
        Assert.Equal("<!DOCTYPE html>\n<html><style>body{", HtmlPreview.Normalize("```html\n<!DOCTYPE html>\n<html><style>body{"));
        // Prose ahead of the document, with or without a fence after it.
        Assert.Equal("<html><body>x", HtmlPreview.Normalize("HTML:\n<html><body>x"));
        Assert.Equal("<!doctype html><p>x", HtmlPreview.Normalize("Here you go:\n```html\n<!doctype html><p>x"));
        Assert.Equal("<html>x</html>", HtmlPreview.Normalize("<think>\n</think>\n<html>x</html>"));
        // Markup ahead of <html> is content, not chatter, and stays.
        Assert.Equal("<p>a</p><html>x", HtmlPreview.Normalize("<p>a</p><html>x"));
    }
}
