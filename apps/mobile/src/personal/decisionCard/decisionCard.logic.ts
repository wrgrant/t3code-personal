import { isDecisionCard } from "@t3tools/shared/personal/decisionCards";

interface DecisionRequest {
  readonly requestId: string;
  readonly questions: ReadonlyArray<{ readonly id: string }>;
}

/** The thread's open work-item decision, or null. Upstream's question card never sees it. */
export function openDecisionCard<R extends DecisionRequest>(
  userInputs: ReadonlyArray<R> | undefined,
): R | null {
  return userInputs?.find(isDecisionCard) ?? null;
}

/** The answer the server takes for a decision: the card's one question, the trimmed text. */
export function decisionAnswer(questionId: string, text: string): Record<string, string> | null {
  const answer = text.trim();
  return answer === "" ? null : { [questionId]: answer };
}
