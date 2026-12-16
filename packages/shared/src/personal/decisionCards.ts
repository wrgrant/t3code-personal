/**
 * Work-item decision cards are message-mode questions whose runtime request id names the item and
 * revision (`decision:<item id>:<revision>`, set by the server's work-item hooks). The fork's card
 * answers them, so upstream's blocking question panel, on the web and the phone, leaves them out
 * and the composer stays free for ordinary messages.
 */
const DECISION_REQUEST = /^decision:[^:]+:\d+$/u;
const NONE: never[] = [];

export const isDecisionCard = (input: { readonly requestId: string }) =>
  DECISION_REQUEST.test(input.requestId);

/** Upstream's pending questions without decision cards; the same empty array while none remain. */
export const withoutDecisionCards = <T extends { readonly requestId: string }>(
  inputs: ReadonlyArray<T>,
): T[] => {
  if (!inputs.some(isDecisionCard)) return inputs as T[];
  const rest = inputs.filter((input) => !isDecisionCard(input));
  return rest.length === 0 ? NONE : rest;
};

/**
 * The answer key a card adds when William clicks one of its options: the option's index, as a
 * string (answer values are strings, arrays or objects on the wire). The
 * server reads a clicked option's declared intent through it; typed words never carry it, even
 * when they match a label, so typing a label is read as words.
 */
export const DECISION_CHOICE_KEY = "choice";

/**
 * The answers a decision card sends: its one question's trimmed text, plus the clicked option's
 * index when `choice` is given. Null when the text is blank.
 */
export const decisionAnswers = (
  questionId: string,
  text: string,
  choice?: number,
): Record<string, string> | null => {
  const answer = text.trim();
  if (answer === "") return null;
  return choice === undefined
    ? { [questionId]: answer }
    : { [questionId]: answer, [DECISION_CHOICE_KEY]: String(choice) };
};

/**
 * Where William is in a thread's open cards on one surface: the card in view and its place then.
 * Paging only moves this; it never answers, dismisses or reorders a card.
 */
export interface CardPosition {
  readonly requestId: string;
  readonly index: number;
}

/** The item a card asks about, so a revised card (a new revision of the same item) stays in view. */
const cardItem = (requestId: string) => /^decision:([^:]+):\d+$/u.exec(requestId)?.[1];

/**
 * The card in view among a thread's open cards (oldest first, as the server keeps them): the
 * remembered card, or its revision, while it is open; once it closes, the card that took its
 * place, which is the next one, or the last card when it was the last. The oldest with no position.
 */
export function cardInView<R extends { readonly requestId: string }>(
  cards: ReadonlyArray<R>,
  at: CardPosition | undefined,
): { readonly card: R; readonly index: number } | null {
  if (cards.length === 0) return null;
  if (at === undefined) return { card: cards[0]!, index: 0 };
  let found = cards.findIndex((card) => card.requestId === at.requestId);
  const item = cardItem(at.requestId);
  if (found < 0 && item !== undefined) {
    found = cards.findIndex((card) => cardItem(card.requestId) === item);
  }
  const index = found >= 0 ? found : Math.min(at.index, cards.length - 1);
  return { card: cards[index]!, index };
}

/** The position one card back (-1) or on (+1), or undefined past either end. */
export function stepCard<R extends { readonly requestId: string }>(
  cards: ReadonlyArray<R>,
  index: number,
  delta: -1 | 1,
): CardPosition | undefined {
  const next = cards[index + delta];
  return next === undefined ? undefined : { requestId: next.requestId, index: index + delta };
}

/**
 * Each surface's position per thread (`environmentId` + `threadId`), kept in memory while the app
 * runs, so paging survives switching threads. Subscribe-shaped for `useSyncExternalStore`.
 */
export function createCardPositions() {
  const positions = new Map<string, CardPosition>();
  const listeners = new Set<() => void>();
  return {
    key: (environmentId: string, threadId: string) => `${environmentId}\u0000${threadId}`,
    get: (key: string) => positions.get(key),
    set(key: string, position: CardPosition) {
      positions.set(key, position);
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
