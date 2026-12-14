import { describe, expect, it } from "@effect/vitest";

import { decisionAnswer, openDecisionCard } from "./decisionCard.logic";

const question = { requestId: "req-provider-1", questions: [{ id: "q" }] };
const card = { requestId: "decision:wi_0123456789ab:3", questions: [{ id: "decision" }] };

describe("phone decision card", () => {
  it("picks the work-item decision, never an agent's own question", () => {
    expect(openDecisionCard([question, card])).toBe(card);
    expect(openDecisionCard([question])).toBeNull();
    expect(openDecisionCard(undefined)).toBeNull();
  });

  it("answers its one question with trimmed text, and nothing when blank", () => {
    expect(decisionAnswer("decision", "  Ship it ")).toEqual({ decision: "Ship it" });
    expect(decisionAnswer("decision", "   ")).toBeNull();
  });

  it("marks a tapped option by its index, and typed words by nothing, even a label's", () => {
    expect(decisionAnswer("decision", "Ship both", 0)).toEqual({
      decision: "Ship both",
      choice: "0",
    });
    expect(decisionAnswer("decision", "Ship both")).toEqual({ decision: "Ship both" });
  });
});
