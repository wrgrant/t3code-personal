import { withoutVoiceMarkers } from "./voiceMarkers.ts";

/**
 * Pure, deterministic speech form of a reply (README: voiceCall › Spoken summaries): drops code,
 * tables, paths, URLs and markdown syntax, leaving one short phrase per dropped block ("I put the
 * code on screen.") and handling `[[continue]]`/`[[quiet]]` via `voiceMarkers.ts`.
 */

/** Inline code longer than this is code, not a word; shorter (`main`, `pnpm`) is read as a word. */
export const MAX_SPOKEN_INLINE_CODE = 12;

export const SAID_FOR = {
  code: "I put the code on screen.",
  table: "There's a table on screen.",
  image: "There's an image on screen.",
} as const;

export interface SpokenVersion {
  /** What the voice says: plain sentences, no markdown. */
  readonly text: string;
  readonly words: number;
  /** Share of the reply's characters that weren't speech (code, tables, paths, links, syntax), 0–1. */
  readonly nonSpeech: number;
}

const FENCE = /^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:\n {0,3}\1[^\n]*(?=\n|(?![\s\S]))|(?![\s\S]))/gm;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const URL = /\b(?:https?|file|t3-thread|obsidian):\/\/[^\s)>\]]+/g;
const PATH =
  /(?:^|(?<=[\s("'[]))(?:~|\.{1,2})?\/?(?:[\w.@%+-]+\/)+[\w.@%+-]+(?::\d+(?::\d+)?)?(?=[\s,;:.!?)"'\]]|$)/g;
/** A bare file name with a code extension: `broker.ts`, `README.md`, `package.json`. */
const FILE_NAME =
  /\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|toml|py|sh|rs|go|swift|kt|css|html|lock|sql)\b(?::\d+)?/g;

const countWords = (text: string) =>
  text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Ends a line of prose with a stop, so list items and short lines read as sentences. */
function asSentence(line: string): string {
  const trimmed = line
    .trim()
    .replace(/[:;,–-]+$/, "")
    .trim();
  if (trimmed === "") return "";
  return /[.!?…]["')\]]?$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The reply's text with its blocks replaced by markers `\u0000kind\u0000` and inline noise out. */
function prose(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(FENCE, "\n\u0000code\u0000\n");
  // Tables: two or more pipe rows with a rule under the header.
  const lines = text.split("\n");
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? "")) {
      while (index + 1 < lines.length && TABLE_ROW.test(lines[index + 1]!)) index++;
      out.push("\u0000table\u0000");
      continue;
    }
    out.push(line);
  }
  text = out.join("\n");
  // Images, then links: a link reads as its label unless the label is itself a URL or path.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "\n\u0000image\u0000\n");
  text = text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, label?: string) =>
    (label ?? target.split("/").pop() ?? "").trim(),
  );
  text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_m, label: string) =>
    URL.test(label) || /[/\\]/.test(label) || /^`[^`]*`$/.test(label.trim()) ? "" : label,
  );
  URL.lastIndex = 0;
  // Inline code: a short word stays (without backticks), anything longer goes.
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const inner = code.trim();
    return inner.length <= MAX_SPOKEN_INLINE_CODE && !/[/\\(){}=<>;|$]/.test(inner) ? inner : "";
  });
  text = text.replace(URL, "").replace(/<https?:[^>]*>/g, "");
  text = text.replace(PATH, "").replace(FILE_NAME, "");
  // HTML tags, headings, rules, quotes, emphasis.
  text = text.replace(/<\/?[a-z][^>]*>/gi, "");
  text = text.replace(/^\s{0,3}#{1,6}\s+.*$/gm, "");
  text = text.replace(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/gm, "");
  text = text.replace(/^\s*>\s?/gm, "");
  text = text
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(?<![\w*])[*_](?!\s)(.+?)(?<!\s)[*_](?![\w*])/g, "$1");
  text = text.replace(/~~(.+?)~~/g, "$1");
  return text;
}

/** The reply as speech, with how much of it was speech at all. */
export function spokenVersionOf(markdown: string): SpokenVersion {
  const unmarked = withoutVoiceMarkers(markdown);
  const total = unmarked.replace(/\s+/g, "").length;
  const said = new Set<string>();
  const sentences: string[] = [];
  for (const raw of prose(unmarked).split("\n")) {
    const block = /^\u0000(\w+)\u0000$/.exec(raw.trim());
    if (block !== null) {
      const kind = block[1] as keyof typeof SAID_FOR;
      if (!said.has(kind)) sentences.push(SAID_FOR[kind]);
      said.add(kind);
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(raw);
    const line = (item === null ? raw : item[1]!)
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // A line left as only punctuation or a dangling connector was all path or code.
    if (!/[\p{L}\p{N}]{2,}/u.test(line)) continue;
    sentences.push(asSentence(line));
  }
  const text = sentences.join(" ").replace(/\s+/g, " ").trim();
  const kept = text.replace(/\s+/g, "").length;
  const phrases = [...said].reduce(
    (size, kind) => size + SAID_FOR[kind as keyof typeof SAID_FOR].replace(/\s+/g, "").length,
    0,
  );
  const nonSpeech = total === 0 ? 0 : Math.min(1, Math.max(0, 1 - (kept - phrases) / total));
  return { text, words: countWords(text), nonSpeech };
}

/** The reply as the voice says it: prose only, each dropped block named once. */
export function spokenVersion(markdown: string): string {
  return spokenVersionOf(markdown).text;
}

/** Past this many spoken words, a reply is summarized rather than read. */
export const SUMMARY_OVER_WORDS = 80;
/** Past this share of non-speech (code, tables, paths), a reply is summarized rather than read. */
export const SUMMARY_OVER_NON_SPEECH = 0.4;

/** Whether a reply is long or code-heavy enough that the voice summarizes it instead. */
export function needsSpokenSummary(spoken: SpokenVersion): boolean {
  return spoken.words > SUMMARY_OVER_WORDS || spoken.nonSpeech > SUMMARY_OVER_NON_SPEECH;
}

/**
 * The first two or three sentences, for when the summary is slow or fails: two, and a third only
 * while the three stay under about 50 words.
 */
export function leadSentences(text: string, maxWords = 50): string {
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+["')\]]?|$)/g)?.map((s) => s.trim()) ?? [];
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (sentence === "") continue;
    if (kept.length >= 2 && countWords([...kept, sentence].join(" ")) > maxWords) break;
    kept.push(sentence);
    if (kept.length === 3) break;
  }
  return kept.join(" ");
}
