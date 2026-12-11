import { describe, expect, it } from "vite-plus/test";

import { isDecisionCard, withoutDecisionCards } from "./decisionCards.ts";

describe("decision cards", () => {
  it("leaves only upstream's own questions for its question panel", () => {
    const question = { requestId: "req-provider-1" };
    const card = { requestId: "decision:wi_0123456789ab:3" };
    expect(isDecisionCard(card)).toBe(true);
    expect(isDecisionCard(question)).toBe(false);
    expect(isDecisionCard({ requestId: "decision:wi_1:x" })).toBe(false);
    const inputs = [question];
    expect(withoutDecisionCards(inputs)).toBe(inputs);
    expect(withoutDecisionCards([card, question])).toEqual([question]);
    expect(withoutDecisionCards([card])).toBe(withoutDecisionCards([card]));
    expect(withoutDecisionCards([card])).toEqual([]);
  });
});
