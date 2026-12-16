export {
  cardInView,
  createCardPositions,
  decisionAnswers,
  stepCard,
  isDecisionCard,
  withoutDecisionCards,
} from "@t3tools/shared/personal/decisionCards";

/** The card's question text without the attachment's markdown copy the server appended to it. */
export const withoutAttachmentCopy = (text: string, fallback: string | undefined) =>
  fallback !== undefined && fallback !== "" && text.endsWith(fallback)
    ? text.slice(0, text.length - fallback.length)
    : text;

// A heading, list item, quote, fence or table row starting a line, or a link, bold or code span.
const MARKDOWN =
  /^(?:#{1,6}\s|\s*(?:[-*+]|\d{1,9}[.)])\s|>\s|```|~~~|\|.*\|\s*$)|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`/mu;

/** Text written in markdown, which a card shows rendered (with its source a click away). */
export const looksLikeMarkdown = (text: string) => MARKDOWN.test(text);

/**
 * Answers William typed or sent on a card that has not reached the server, kept per item outside
 * the card, so they outlive it. A card can leave while he writes: the owner revises the item and
 * asks again (a new card), or the card is answered in another window or withdrawn. His words then
 * move into the new card, or stay as a "Not sent" notice, never vanish.
 */
export interface UnsentAnswer {
  /** The card the words were written for. */
  readonly requestId: string;
  readonly text: string;
  /** On its way to the server: not unsent unless the send fails. */
  readonly sending: boolean;
}

const DECISION_REQUEST = /^decision:(.+):\d+$/u;

/** The item a card's request id names, or undefined for a request that is not a card. */
export const decisionItemId = (requestId: string) => DECISION_REQUEST.exec(requestId)?.[1];

/** The key an item's unsent answer is kept under. */
export const itemAnswerKey = (environmentId: string, threadId: string, itemId: string) =>
  `${environmentId}\u0000${threadId}\u0000${itemId}`;

/** The key for a card's item, or undefined for a request that is not a card. */
export const unsentAnswerKey = (environmentId: string, threadId: string, requestId: string) => {
  const itemId = decisionItemId(requestId);
  return itemId === undefined ? undefined : itemAnswerKey(environmentId, threadId, itemId);
};

let unsent: ReadonlyMap<string, UnsentAnswer> = new Map();
const listeners = new Set<() => void>();

const replace = (next: Map<string, UnsentAnswer>) => {
  unsent = next;
  for (const listener of listeners) listener();
};

export const unsentAnswers = {
  get: (key: string | undefined) => (key === undefined ? undefined : unsent.get(key)),
  /** Every kept answer, as one snapshot that changes only when one does. */
  all: () => unsent,
  /** Keeps `text` (empty clears it), for `requestId`. */
  set(key: string | undefined, requestId: string, text: string, sending = false) {
    if (key === undefined) return;
    const next = new Map(unsent);
    if (text.trim() === "") next.delete(key);
    else next.set(key, { requestId, text, sending });
    replace(next);
  },
  clear(key: string | undefined) {
    if (key === undefined || !unsent.has(key)) return;
    const next = new Map(unsent);
    next.delete(key);
    replace(next);
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/**
 * The kept answers to show as "Not sent" in one thread: those whose item has no open card there
 * (answered elsewhere, withdrawn), limited to `itemId` when given. Answers in flight are left out.
 */
export const orphanedAnswers = (
  kept: ReadonlyMap<string, UnsentAnswer>,
  scope: { environmentId: string; threadId: string; itemId?: string | undefined },
  openRequestIds: ReadonlyArray<string>,
) => {
  const openItems = new Set(openRequestIds.map(decisionItemId));
  const prefix = itemAnswerKey(scope.environmentId, scope.threadId, "");
  return [...kept].filter(([key, answer]) => {
    const itemId = decisionItemId(answer.requestId);
    return (
      key.startsWith(prefix) &&
      !answer.sending &&
      !openItems.has(itemId) &&
      (scope.itemId === undefined || itemId === scope.itemId)
    );
  });
};

/** What a card for `requestId` starts from: its own draft, or words written for an earlier card. */
export const draftForCard = (kept: UnsentAnswer | undefined, requestId: string) =>
  kept === undefined || kept.sending
    ? { text: "", carried: false }
    : { text: kept.text, carried: kept.requestId !== requestId };
