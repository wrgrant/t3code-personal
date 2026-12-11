/**
 * What a decision card shows beside its question: one page, image or text, plus Open links. The
 * question text ends with a markdown copy (`attachmentFallback`) for clients that render only the
 * question, such as the phone; the web card strips it. Pure, so the orchestrator hooks import it.
 */
// oxlint-disable effecttsgo/node-builtin-import -- pure path string handling for attachment names; no file access.
import * as NodePath from "node:path";

import { parseAttachmentFileExtension } from "../../attachmentStore.ts";
import {
  CARD_ATTACHMENT_LIMITS,
  type CardAttachment,
  type CardAttachmentInput,
  fitText,
} from "./schemas.ts";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

/** An html_render attachment id: html_render returns it as `htmlRender.attachmentId`. */
export const isPageAttachmentId = (value: string) =>
  !value.includes("/") && parseAttachmentFileExtension(value) === "html";

const characters = (text: string) => Array.from(text).length;

/** The first thing wrong with an attachment, in words the agent can act on; undefined when fine. */
export const checkCardAttachment = (input: CardAttachmentInput): string | undefined => {
  const shown = [input.page, input.image, input.text].filter((value) => value !== undefined);
  if (shown.length === 0 && (input.open ?? []).length === 0) {
    return "Give the attachment a page, image, text or open links.";
  }
  if (shown.length > 1) {
    return "Pass one of page, image or text; add open links beside it.";
  }
  if (input.text !== undefined) {
    if (input.text.trim() === "") return "The attachment's text is empty.";
    const length = characters(input.text);
    if (length > CARD_ATTACHMENT_LIMITS.text) {
      return `The attachment's text is ${length} characters; a card shows at most ${CARD_ATTACHMENT_LIMITS.text}, never cut. Put it in an .html page and pass page instead.`;
    }
  }
  if (input.page !== undefined && !isPageAttachmentId(input.page)) {
    if (!NodePath.isAbsolute(input.page) || !/\.html?$/iu.test(input.page)) {
      return "page must be an html_render attachmentId or an absolute .html file path.";
    }
  }
  if (input.image !== undefined) {
    if (!NodePath.isAbsolute(input.image)) return "image must be an absolute file path.";
    if (!IMAGE_EXTENSIONS.has(NodePath.extname(input.image).toLowerCase())) {
      return "image must be a .png, .jpg, .jpeg, .gif or .webp file.";
    }
  }
  const open = input.open ?? [];
  if (open.length > CARD_ATTACHMENT_LIMITS.open) {
    return `Pass at most ${CARD_ATTACHMENT_LIMITS.open} open links.`;
  }
  const bad = open.find((link) => !isHttpUrl(link.target) && !NodePath.isAbsolute(link.target));
  if (bad !== undefined) {
    return `Open link "${bad.target}" must be an http(s) URL or an absolute file path.`;
  }
  return undefined;
};

/** An Open button's label: the one given, else the URL's host or the file's name. */
export const openLabel = (link: { readonly target: string; readonly label?: string | undefined }) =>
  fitText(
    link.label ??
      (isHttpUrl(link.target)
        ? new URL(link.target).hostname.replace(/^www\./u, "")
        : NodePath.basename(link.target)),
    CARD_ATTACHMENT_LIMITS.label,
  );

/** A link destination with spaces and parentheses escaped, as T3's chat links write them. */
const linkTarget = (target: string) =>
  target.replace(/[ ()]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** A fence longer than any backtick run in `text`, so the text shows verbatim. */
const fenceFor = (text: string) => {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/gu), (match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
};

/**
 * The attachment as plain markdown, appended to the card's question text. A client that renders
 * only the question (the phone) shows the text in full, the links, and a pointer to the page or
 * image; the web card strips it and renders the attachment itself. Empty when there is none.
 */
export const attachmentFallback = (attachment: CardAttachment | undefined): string => {
  if (attachment === undefined) return "";
  const title = attachment.title;
  const parts: string[] = [];
  if (attachment.text !== undefined) {
    const fence = fenceFor(attachment.text);
    parts.push(
      ...(title === undefined ? [] : [`**${title}**`]),
      `${fence}text\n${attachment.text}\n${fence}`,
    );
  }
  if (attachment.page !== undefined) {
    parts.push(`**Page: ${title ?? "attached page"}**, shown on the card in T3 on a computer.`);
  }
  if (attachment.image !== undefined) {
    parts.push(`**Image: ${title ?? "attached image"}**, shown on the card in T3 on a computer.`);
  }
  if (attachment.open !== undefined && attachment.open.length > 0) {
    parts.push(
      attachment.open.map((link) => `- [${link.label}](${linkTarget(link.target)})`).join("\n"),
    );
  }
  return `\n\n---\n\n${parts.join("\n\n")}`;
};
