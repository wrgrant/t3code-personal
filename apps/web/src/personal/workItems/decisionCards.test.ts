import { describe, expect, it } from "vite-plus/test";

import {
  isDecisionCard,
  looksLikeMarkdown,
  withoutAttachmentCopy,
  withoutDecisionCards,
} from "./decisionCards";

describe("decision cards", () => {
  it("leaves only upstream's own questions for its question panel", () => {
    const question = { requestId: "req-provider-1" };
    const card = { requestId: "decision:wi_0123456789ab:3" };
    expect(isDecisionCard(card)).toBe(true);
    expect(isDecisionCard(question)).toBe(false);
    const inputs = [question];
    expect(withoutDecisionCards(inputs)).toBe(inputs);
    expect(withoutDecisionCards([card, question])).toEqual([question]);
    expect(withoutDecisionCards([card])).toBe(withoutDecisionCards([card]));
    expect(withoutDecisionCards([card])).toEqual([]);
  });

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
