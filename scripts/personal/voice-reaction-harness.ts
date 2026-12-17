// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- A benchmark run by hand on William's Mac.
// The voice reactions harness (W118): ten scripted turns through the real local engine and a real
// Haiku process on the signed-in `claude` CLI. The transcriber is fake and nothing is synthesized
// or played. It spends a little plan usage, so it is run by hand:
//   node scripts/personal/voice-reaction-harness.ts <report.md>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { VoiceEngineEvent } from "../../apps/server/src/personal/voice/engine.ts";
import {
  makeLocalEngine,
  SENT_CONFIRMATION,
} from "../../apps/server/src/personal/voice/localEngine.ts";
import {
  promisesOutcome,
  startClaudeVoiceBrain,
  type VoiceBrain,
} from "../../apps/server/src/personal/voice/voiceBrain.ts";

const TURNS = [
  "Um, it cut me off again mid sentence, can you get the agent to look at why?",
  "Is it the thirty second thing or the pause detection?",
  "Okay and also make the sidebar rows a bit shorter.",
  "Can you check whether the tests passed on the last build?",
  "I want the phone to show my own messages as mine, not as the agent.",
  "What's the status of the dentist reminder bug?",
  "Let's also add a setting so I can turn these reactions off.",
  "No wait, make that one default to on.",
  "Can you have it draft a note to David about the coach rankings?",
  "Alright, and push the branch when it's green.",
];
/** The model warms up while the call rings. */
const RING_MS = 4_000;
/** Between one transcript and the next: his next sentence plus the end-of-turn wait. */
const GAP_MS = 2_500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
};
const cell = (text: string) => text.replace(/\|/g, "/").replace(/\n/g, " ");

async function main(report: string) {
  const brain = startClaudeVoiceBrain();
  // Every reply, kept even when the engine has given up on it, to show how late a slow one came.
  const replies: Array<{ text: string; ms: number }> = [];
  const timed: VoiceBrain = {
    react: Effect.fn("VoiceReactionHarness.react")(function* (turn: string) {
      const sentAt = performance.now();
      const reply = yield* Effect.forkDetach(
        brain
          .react(turn)
          .pipe(
            Effect.tap((text) =>
              Effect.sync(() => replies.push({ text, ms: Math.round(performance.now() - sentAt) })),
            ),
          ),
      );
      return yield* Fiber.join(reply);
    }),
    close: brain.close,
  };
  const local = makeLocalEngine({
    transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
    synthesize: () => Effect.fail({ message: "the harness plays no audio" }),
    brain: Effect.succeed(timed),
  });
  const session = await Effect.runPromise(
    local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" }),
  );
  const events: Array<VoiceEngineEvent> = [];
  await Effect.runPromise(session.attach((event) => events.push(event)));
  const engine = local.session(session.id)!;
  await sleep(RING_MS);

  const rows: Array<{ turn: string; ms: number; reaction: string | null }> = [];
  for (const [index, turn] of TURNS.entries()) {
    const lastItem = engine.speech(0).at(-1)?.id ?? 0;
    const startedAt = performance.now();
    const heard = await Effect.runPromise(engine.hear(new TextEncoder().encode(turn)));
    const ms = Math.round(performance.now() - startedAt);
    // The broker's confirmation after a sent message, as on a real call.
    session.say(SENT_CONFIRMATION, `utt-${index + 1}`);
    const spoken = engine.speech(lastItem).map((item) => item.text);
    rows.push({ turn, ms, reaction: heard.reacted === true ? (spoken[0] ?? null) : null });
    await sleep(GAP_MS);
  }
  session.close();
  await sleep(2_000);
  const leftOver = NodeChildProcess.spawnSync("pgrep", ["-f", "claude-haiku-5-5 --effort low"], {
    encoding: "utf8",
  }).stdout.trim();

  const delegated = events.flatMap((event) =>
    event.type === "delegation" ? [event.text ?? ""] : [],
  );
  const verbatim = TURNS.filter((turn, index) => delegated[index] === turn).length;
  const reacted = rows.filter((row) => row.reaction !== null);
  const promises = reacted.filter((row) => promisesOutcome(row.reaction!)).length;
  const lines = [
    "# Voice reactions harness",
    "",
    `Run ${new Date().toISOString()}: ten scripted turns through \`localEngine.hear\` with a real \`claude-haiku-5-5\` process (low effort, warm, signed-in CLI). The transcriber was fake, no audio was synthesized or played, and turns came ${GAP_MS / 1000} s apart after a ${RING_MS / 1000} s ring.`,
    "",
    `- **Median reaction latency:** ${Math.round(median(reacted.map((row) => row.ms)))} ms over the ${reacted.length} spoken reactions (target under 1,000 ms). This is the time from the transcript to the reaction text. Max ${Math.max(...rows.map((row) => row.ms))} ms.`,
    `- **Verbatim to the thread:** ${verbatim} of ${TURNS.length} turns were delegated byte for byte, ${delegated.length} delegations in all.`,
    `- **Promises spoken:** ${promises}. ${rows.length - reacted.length} turns got no reaction (too slow, or filtered), so the received cue played for them.`,
    `- **Model process after hang-up:** ${leftOver === "" ? "gone" : `still running (${leftOver})`}.`,
    "",
    "| # | William | Spoken reaction | ms to speech | Model's raw reply (ms after sending) |",
    "|---|---|---|---|---|",
    ...rows.map((row, index) => {
      const reply = replies[index];
      return `| ${index + 1} | ${row.turn} | ${row.reaction ?? "*(none: cue plays)*"} | ${row.ms} | ${reply === undefined ? "(none)" : `${cell(reply.text)} (${reply.ms})`} |`;
    }),
    "",
  ];
  NodeFS.writeFileSync(report, lines.join("\n"));
  console.log(lines.slice(0, 8).join("\n"));
  const passed = verbatim === TURNS.length && promises === 0 && leftOver === "";
  process.exit(passed ? 0 : 1);
}

const report = process.argv[2];
if (report === undefined) {
  console.error("usage: node scripts/personal/voice-reaction-harness.ts <report.md>");
  process.exit(2);
}
await main(report);
