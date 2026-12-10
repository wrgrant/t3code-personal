export { isDecisionCard, withoutDecisionCards } from "@t3tools/shared/personal/decisionCards";

/** The card's question text without the attachment's markdown copy the server appended to it. */
export const withoutAttachmentCopy = (text: string, fallback: string | undefined) =>
  fallback !== undefined && fallback !== "" && text.endsWith(fallback)
    ? text.slice(0, text.length - fallback.length)
    : text;
