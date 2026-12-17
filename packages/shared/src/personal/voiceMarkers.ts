/**
 * Fast answers' `[[continue: the task]]` and `[[quiet]]` (README: voiceCall › Fast answers): the
 * server acts on them (`voice/relay.ts`); the desktop and phone never show or read them aloud.
 */

const CONTINUE_MARK = /\[\[\s*continue\s*:\s*([\s\S]*?)\]\]/gi;
const QUIET_MARK = /\[\[\s*quiet\s*\]\]/gi;
/**
 * A marker still streaming in at the end of a reply: `[[`, `[[con`, `[[continue: the ta`,
 * `[[quiet`. Hidden until it closes, so it never flashes as raw text.
 */
const OPEN_MARK =
  /\[\[\s*(?:c(?:o(?:n(?:t(?:i(?:n(?:u(?:e[^\]]*)?)?)?)?)?)?)?|q(?:u(?:i(?:e(?:t)?)?)?)?)?\]?$/i;

/** The longest "Continuing: …" summary, in characters. */
export const CONTINUING_SUMMARY_CHARS = 80;

/** The tasks a reply hands to follow-up turns, in order, each on one line. */
export function voiceContinueTasks(markdown: string): ReadonlyArray<string> {
  if (!markdown.includes("[[")) return [];
  return [...markdown.matchAll(CONTINUE_MARK)]
    .map((match) => (match[1] ?? "").replace(/\s+/g, " ").trim())
    .filter((task) => task !== "");
}

/** The reply as people see and hear it: no markers, no blank lines they leave behind. */
export function withoutVoiceMarkers(markdown: string): string {
  if (!markdown.includes("[[")) return markdown;
  const stripped = markdown
    .replace(CONTINUE_MARK, "")
    .replace(QUIET_MARK, "")
    .replace(OPEN_MARK, "");
  if (stripped === markdown) return markdown;
  return stripped
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A reply that was only `[[quiet]]`: there is nothing to show. */
export function isQuietVoiceReply(markdown: string): boolean {
  return /\[\[\s*quiet\s*\]\]/i.test(markdown) && withoutVoiceMarkers(markdown) === "";
}

/** The muted line under a reply that handed work on: one line, cut at a word, or null. */
export function continuingSummary(
  markdown: string,
  limit = CONTINUING_SUMMARY_CHARS,
): string | null {
  const task = voiceContinueTasks(markdown)[0];
  if (task === undefined) return null;
  if (task.length <= limit) return task;
  const cut = task.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "")}…`;
}

export {
  leadSentences,
  needsSpokenSummary,
  spokenVersion,
  spokenVersionOf,
  type SpokenVersion,
} from "./spokenVersion.ts";
