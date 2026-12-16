import { describe, expect, it } from "vite-plus/test";

import {
  cardInView,
  createCardPositions,
  isDecisionCard,
  stepCard,
  withoutDecisionCards,
} from "./decisionCards.ts";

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

describe("card pager", () => {
  const cards = ["a", "b", "c", "d"].map((item) => ({ requestId: `decision:${item}:1` }));

  it("starts on the oldest card and steps within the ends", () => {
    expect(cardInView(cards, undefined)).toEqual({ card: cards[0], index: 0 });
    expect(cardInView([], undefined)).toBeNull();
    expect(stepCard(cards, 0, -1)).toBeUndefined();
    expect(stepCard(cards, 0, 1)).toEqual({ requestId: "decision:b:1", index: 1 });
    expect(stepCard(cards, 3, 1)).toBeUndefined();
  });

  it("keeps the remembered card in view when cards around it come and go", () => {
    const at = { requestId: "decision:c:1", index: 2 };
    expect(cardInView(cards, at)?.card).toBe(cards[2]);
    // An older card answered elsewhere: c moves to index 1 and stays in view.
    expect(cardInView(cards.slice(1), at)).toEqual({ card: cards[2], index: 1 });
  });

  it("moves to the next card once the one in view is answered", () => {
    const at = { requestId: "decision:b:1", index: 1 };
    const rest = cards.filter((card) => card.requestId !== at.requestId);
    expect(cardInView(rest, at)?.card.requestId).toBe("decision:c:1");
    // The last card answered: the one before it, now last.
    const last = { requestId: "decision:d:1", index: 3 };
    expect(cardInView(cards.slice(0, 3), last)?.card.requestId).toBe("decision:c:1");
  });

  it("follows a card's revision rather than its old place", () => {
    const revised = [cards[0]!, cards[2]!, cards[3]!, { requestId: "decision:b:2" }];
    const at = { requestId: "decision:b:1", index: 1 };
    expect(cardInView(revised, at)).toEqual({ card: revised[3], index: 3 });
  });

  it("remembers a position per thread and tells subscribers", () => {
    const positions = createCardPositions();
    const seen: string[] = [];
    const stop = positions.subscribe(() => seen.push("changed"));
    const key = positions.key("env", "thread-1");
    positions.set(key, { requestId: "decision:b:1", index: 1 });
    expect(positions.get(key)?.index).toBe(1);
    expect(positions.get(positions.key("env", "thread-2"))).toBeUndefined();
    stop();
    positions.set(key, { requestId: "decision:c:1", index: 2 });
    expect(seen).toEqual(["changed"]);
  });
});
