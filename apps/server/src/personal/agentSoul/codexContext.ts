/**
 * The thread's standing instructions as Codex developer entries. Codex caps each `additionalContext`
 * value at 4,000 bytes (`provider/CodexDeveloperInstructions.ts`), keeps the entries through
 * compaction and re-sends one only when it changes.
 */
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";

type AdditionalContext = Readonly<Record<string, V2TurnStartParams__AdditionalContextEntry>>;

/** Under the 4,000-byte cap, leaving room for the `<key>` wrapper T3 adds on re-injection. */
export const CODEX_THREAD_INSTRUCTIONS_ENTRY_MAX_BYTES = 3_600;

const utf8 = new TextEncoder();

/** Splits text into pieces of at most `maxBytes` UTF-8 bytes, at a line break where one fits. */
export function splitUtf8(text: string, maxBytes: number): ReadonlyArray<string> {
  const pieces: string[] = [];
  let rest = text;
  while (utf8.encode(rest).length > maxBytes) {
    // The longest prefix that fits, by code point so a character is never cut in half.
    let fits = 0;
    let bytes = 0;
    for (const char of rest) {
      const size = utf8.encode(char).length;
      if (bytes + size > maxBytes) break;
      bytes += size;
      fits += char.length;
    }
    const lineBreak = rest.lastIndexOf("\n", fits - 1);
    const cut = lineBreak > fits / 2 ? lineBreak + 1 : fits;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest !== "") pieces.push(rest);
  return pieces;
}

/** The turn's context with the instructions added as `t3_thread_instructions_NN` entries. */
export function withCodexThreadInstructions(
  context: AdditionalContext | undefined,
  threadInstructions: string | undefined,
): AdditionalContext | undefined {
  if (threadInstructions === undefined || threadInstructions === "") return context;
  return {
    ...context,
    ...Object.fromEntries(
      splitUtf8(threadInstructions, CODEX_THREAD_INSTRUCTIONS_ENTRY_MAX_BYTES).map(
        (piece, index) => [
          `t3_thread_instructions_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: piece },
        ],
      ),
    ),
  };
}

/** The turn-start params' `additionalContext` field with the instructions added, or none. */
export function codexAdditionalContextField(
  context: AdditionalContext | undefined,
  threadInstructions: string | undefined,
): { readonly additionalContext?: AdditionalContext } {
  const additionalContext = withCodexThreadInstructions(context, threadInstructions);
  return additionalContext ? { additionalContext } : {};
}
