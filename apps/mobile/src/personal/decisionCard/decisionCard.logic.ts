import {
  type CardPosition,
  cardInView,
  createCardPositions,
  decisionAnswers,
  isDecisionCard,
  stepCard,
} from "@t3tools/shared/personal/decisionCards";

interface DecisionRequest {
  readonly requestId: string;
  readonly questions: ReadonlyArray<{ readonly id: string }>;
}

/** Above the composer: which of a thread's open cards William paged to, per thread. */
export const cardPositions = createCardPositions();

/**
 * The thread's open work-item decision in view, or null: the card William paged to, the next one
 * once it is answered, else the oldest. Upstream's question card never sees them. `step` is
 * the position one card back or on, undefined past either end.
 */
export function openDecisionCard<R extends DecisionRequest>(
  userInputs: ReadonlyArray<R> | undefined,
  position?: CardPosition,
): {
  readonly card: R;
  readonly index: number;
  readonly total: number;
  readonly step: (delta: -1 | 1) => CardPosition | undefined;
} | null {
  const cards = userInputs?.filter(isDecisionCard) ?? [];
  const inView = cardInView(cards, position);
  if (inView === null) return null;
  return {
    ...inView,
    total: cards.length,
    step: (delta) => stepCard(cards, inView.index, delta),
  };
}

/**
 * The answer the server takes for a decision: the card's one question, the trimmed text, and on a
 * tap the option's index, so the server reads that option's intent. Typed text carries none.
 */
export const decisionAnswer = decisionAnswers;
