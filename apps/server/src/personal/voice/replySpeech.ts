import {
  leadSentences,
  needsSpokenSummary,
  spokenVersionOf,
} from "@t3tools/shared/personal/voiceMarkers";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isRateLimitText, type VoiceBrain } from "./voiceBrain.ts";

/**
 * Turns a thread reply into speech (README: voiceCall › Spoken summaries): short plain replies
 * speak `spokenVersion` directly; long (>80 words) or non-speech-heavy (>40%) replies ask the warm
 * Haiku brain for a 2–4 sentence summary, falling back to `leadSentences` after 2.5 s or on error.
 */

/** Past this wait for Haiku, the voice speaks the lead sentences instead. */
export const SUMMARY_TIMEOUT = Duration.millis(2_500);
/** Cap on the reply sent to Haiku so huge logs or diffs stay fast. */
const MAX_SUMMARY_INPUT_CHARS = 12_000;
/** Prefix that tells the shared voice-brain process to summarize a reply rather than react. */
export const SUMMARY_PROMPT_PREFIX = "Summarize this reply for speech:\n\n";

export interface PreparedReplySpeech {
  readonly text: string;
  readonly source: "spoken" | "summary" | "fallback";
  readonly ms: number;
}

/** What `speech` adds after `alreadySaid` (when an opening streamed before the reply grew long). */
function remainingText(speech: string, alreadySaid: string): string {
  const said = alreadySaid.trim();
  if (said === "") return speech;
  if (speech.startsWith(said)) return speech.slice(said.length).trim();
  return speech
    .split(/(?<=[.!?…])\s+/)
    .filter((sentence) => sentence.trim() !== "" && !said.includes(sentence.trim()))
    .join(" ")
    .trim();
}

/** Builds the user message sent to the warm Haiku voice brain for one long reply. */
export function summaryPrompt(markdown: string, alreadySaid = ""): string {
  const trimmed =
    markdown.length > MAX_SUMMARY_INPUT_CHARS
      ? `${markdown.slice(0, MAX_SUMMARY_INPUT_CHARS)}\n[truncated]`
      : markdown;
  const rules = [
    "Write a 2 to 4 sentence spoken summary of the agent's reply below.",
    "Plain speech only: no markdown, lists, code, file paths, or URLs.",
    "Keep any decision or question William must answer.",
    "Never invent anything that isn't in the reply.",
    'End with "The details are on screen." where that fits.',
  ];
  if (alreadySaid.trim() !== "")
    rules.push(
      `Already spoken aloud: "${alreadySaid.trim()}". Summarize only the rest without repeating that.`,
    );
  return `${SUMMARY_PROMPT_PREFIX}${rules.join(" ")}\n\n${trimmed}`;
}

/** Strips accidental markdown or markers from the model's spoken summary; null if empty or rate-limited. */
export function cleanSpokenSummary(raw: string): string | null {
  if (isRateLimitText(raw)) return null;
  const text = raw
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/[*_`#>"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "" || isRateLimitText(text)) return null;
  return text;
}

/** Fallback speech when Haiku is unavailable, slow, or fails. */
function fallbackSpeech(spokenText: string, alreadySaid: string): string {
  const base = alreadySaid.trim() === "" ? spokenText : remainingText(spokenText, alreadySaid);
  const lead = leadSentences(base);
  if (lead !== "") return lead;
  return alreadySaid.trim() === "" ? "The details are on screen." : "";
}

/**
 * Produces the spoken text for a reply, using `spokenVersionOf` directly when short and the warm
 * Haiku voice brain (with a 2.5 s timeout and lead-sentence fallback) when long or code-heavy.
 */
export const prepareReplySpeech = Effect.fn("Voice.prepareReplySpeech")(function* (input: {
  readonly markdown: string;
  readonly alreadySaid?: string;
  readonly brain: VoiceBrain | null;
  readonly timeout?: Duration.Input;
}) {
  const startedAt = yield* Clock.currentTimeMillis;
  const alreadySaid = input.alreadySaid ?? "";
  const spoken = spokenVersionOf(input.markdown);
  if (!needsSpokenSummary(spoken)) {
    const text = alreadySaid.trim() === "" ? spoken.text : remainingText(spoken.text, alreadySaid);
    return {
      text,
      source: "spoken" as const,
      ms: (yield* Clock.currentTimeMillis) - startedAt,
    };
  }
  const fallback = fallbackSpeech(spoken.text, alreadySaid);
  if (input.brain === null) {
    return {
      text: fallback,
      source: "fallback" as const,
      ms: (yield* Clock.currentTimeMillis) - startedAt,
    };
  }
  const ask = input.brain.summarize ?? input.brain.react;
  const raw = yield* ask(summaryPrompt(input.markdown, alreadySaid)).pipe(
    Effect.timeoutOption(input.timeout ?? SUMMARY_TIMEOUT),
    Effect.catchCause(() => Effect.succeed(Option.none<string>())),
  );
  const cleaned = Option.isSome(raw) ? cleanSpokenSummary(raw.value) : null;
  const ms = (yield* Clock.currentTimeMillis) - startedAt;
  if (cleaned !== null) return { text: cleaned, source: "summary" as const, ms };
  return { text: fallback, source: "fallback" as const, ms };
});
