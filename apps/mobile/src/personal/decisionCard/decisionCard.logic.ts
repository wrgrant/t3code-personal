import { decisionAnswers, isDecisionCard } from "@t3tools/shared/personal/decisionCards";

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

/**
 * The answer the server takes for a decision: the card's one question, the trimmed text, and on a
 * tap the option's index, so the server reads that option's intent. Typed text carries none.
 */
export const decisionAnswer = decisionAnswers;
