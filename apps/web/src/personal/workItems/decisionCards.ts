/**
 * Work-item decision cards are message-mode questions whose runtime request id names the item and
 * revision (`decision:<item id>:<revision>`, set by the server's work-item hooks). The fork's card
 * answers them, so upstream's blocking question panel leaves them out.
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
