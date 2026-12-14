import { describe, expect, it } from "vite-plus/test";

import {
  draftForCard,
  looksLikeMarkdown,
  orphanedAnswers,
  unsentAnswerKey,
  unsentAnswers,
  withoutAttachmentCopy,
} from "./decisionCards";

describe("decision card text", () => {
  it("strips the attachment's markdown copy only when the question ends with it", () => {
    const copy = "\n\n---\n\n```text\nExact words\n```";
    expect(withoutAttachmentCopy(`Post this?\n\nYes.${copy}`, copy)).toBe("Post this?\n\nYes.");
    // Not loaded yet, no attachment, or an amended text that no longer ends with it: unchanged.
    expect(withoutAttachmentCopy(`Q?${copy}`, undefined)).toBe(`Q?${copy}`);
    expect(withoutAttachmentCopy("Q?", "")).toBe("Q?");
    expect(withoutAttachmentCopy("Q? amended", copy)).toBe("Q? amended");
  });

  it("renders text written in markdown, and leaves plain text as written", () => {
    expect(looksLikeMarkdown("# Brief\n\nShip it.")).toBe(true);
    expect(looksLikeMarkdown("Plan:\n- one\n- two")).toBe(true);
    expect(looksLikeMarkdown("See [the draft](https://example.com/draft).")).toBe(true);
    expect(looksLikeMarkdown("A **bold** claim")).toBe(true);
    expect(looksLikeMarkdown("| a | b |\n| - | - |")).toBe(true);
    // A post written plainly, hashtags and all, stays exactly as written.
    expect(looksLikeMarkdown("Big week.\nShipped the thing. #buildinpublic")).toBe(false);
    expect(looksLikeMarkdown("Cost is 3 * 4 - 2, about 10.")).toBe(false);
  });
});

describe("unsent answers", () => {
  it("keep William's words per item, so a revised item's new card starts from them", () => {
    const first = "decision:wi_1:1";
    const key = unsentAnswerKey("env", "thread", first);
    // Every revision of an item shares one key; other items and non-card requests don't.
    expect(unsentAnswerKey("env", "thread", "decision:wi_1:4")).toBe(key);
    expect(unsentAnswerKey("env", "thread", "decision:wi_2:1")).not.toBe(key);
    expect(unsentAnswerKey("env", "thread", "request-7")).toBeUndefined();

    const words = "Two fixes on v1: swap the headline, cut pricing. Does the CTA still work?";
    unsentAnswers.set(key, first, words);
    // The same card gets its own draft back; the card raised after the owner revised the item
    // starts from the same words, marked as written for the earlier card.
    expect(draftForCard(unsentAnswers.get(key), first)).toEqual({ text: words, carried: false });
    expect(draftForCard(unsentAnswers.get(key), "decision:wi_1:2")).toEqual({
      text: words,
      carried: true,
    });

    // While sending they are not unsent; a failed send keeps them; a delivered one clears them.
    unsentAnswers.set(key, first, words, true);
    expect(draftForCard(unsentAnswers.get(key), first)).toEqual({ text: "", carried: false });
    unsentAnswers.set(key, first, words);
    expect(unsentAnswers.get(key)?.sending).toBe(false);
    unsentAnswers.clear(key);
    expect(unsentAnswers.get(key)).toBeUndefined();
    // Clearing the field forgets them too.
    unsentAnswers.set(key, first, words);
    unsentAnswers.set(key, first, "  ");
    expect(unsentAnswers.get(key)).toBeUndefined();
  });

  it("show as Not sent once their item has no open card, whatever card the thread shows next", () => {
    const w4 = unsentAnswerKey("env", "thread", "decision:wi_4:3");
    const w5 = unsentAnswerKey("env", "thread", "decision:wi_5:1");
    const other = unsentAnswerKey("env", "other", "decision:wi_9:1");
    unsentAnswers.set(w4, "decision:wi_4:3", "Approve");
    unsentAnswers.set(w5, "decision:wi_5:1", "Cut it", true);
    unsentAnswers.set(other, "decision:wi_9:1", "Elsewhere");
    const scope = { environmentId: "env", threadId: "thread" };
    const keys = (open: ReadonlyArray<string>, itemId?: string) =>
      orphanedAnswers(unsentAnswers.all(), { ...scope, itemId }, open).map(([key]) => key);

    // W4's card was answered in another window and the thread moved on to W5's: W4's words show.
    expect(keys(["decision:wi_5:1"])).toEqual([w4]);
    // While W4 still has an open card (this revision or a newer one), its words stay in the card.
    expect(keys(["decision:wi_4:4", "decision:wi_5:1"])).toEqual([]);
    // In flight is not unsent; scoped to one item, only that item's.
    unsentAnswers.set(w5, "decision:wi_5:1", "Cut it");
    expect(keys([])).toEqual([w4, w5]);
    expect(keys([], "wi_5")).toEqual([w5]);
    for (const key of [w4, w5, other]) unsentAnswers.clear(key);
  });
});
