export { isDecisionCard, withoutDecisionCards } from "@t3tools/shared/personal/decisionCards";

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
