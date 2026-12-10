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
