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
