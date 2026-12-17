// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A benchmark run by hand on William's Mac.
/**
 * Scores barge-in candidates on synthetic calls (`say -o` voices, synthetic rooms and platform
 * cancellers), never a live mic or speaker: `node scripts/personal/voice-echo-bench/bench.ts
 * <clips dir> <results.md>`. The fixtures are described in the vault's results.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  createEchoGate,
  type EchoTuning,
} from "../../../packages/shared/src/personal/voiceCall/echoGate.ts";
import { createUtteranceDetector } from "../../../packages/shared/src/personal/voiceCall/utteranceDetector.ts";
import { createPbfdaf } from "./pbfdaf.ts";
import { convolve, gaussian, random, RATE, readWavF32, rms, roomImpulse } from "./signal.ts";

const [clipsDir = "voice-echo-clips", resultsPath = "results.md"] = process.argv.slice(2);
const CHUNK = 1_600;
/** BENCH_TUNING='{"marginDb":12}' overrides the gate's knobs for a sweep. */
const tuning: Partial<EchoTuning> | undefined =
  process.env.BENCH_TUNING === undefined ? undefined : JSON.parse(process.env.BENCH_TUNING);

const VOICES = ["Samantha", "Daniel", "Karen", "Moira"];
const USERS = ["Fred", "Tessa"];
const REPLIES = [
  "Exactly, with one important distinction. We deliberately break an isolated test copy, never the live system, and the standard follows how much you depend on it.",
  "The build finished a few minutes ago. Two tests failed in the sidebar suite, both about the pinned shelf, and the agent is looking at them now.",
  "Got it. I'll pass the question about the watchdog to the agent and read you its answer as soon as it comes back.",
  "There are three open items on this thread. The first is waiting on a review, the second is blocked on the server update, and the third is new.",
];
const INTERRUPTIONS = ["Wait, hold on a second.", "No, stop, that's not what I meant."];

function clip(voice: string, text: string, name: string) {
  const path = NodePath.join(clipsDir, `${name}.wav`);
  if (!NodeFS.existsSync(path))
    NodeChildProcess.execFileSync("say", [
      "-v",
      voice,
      "-o",
      path,
      "--file-format=WAVE",
      "--data-format=LEF32@16000",
      text,
    ]);
  return readWavF32(path);
}

type Platform = "none" | "aec-start" | "aec";
interface Fixture {
  readonly group: string;
  readonly voice: number;
  readonly delayMs: number;
  readonly rt60: number;
  /** Raw echo at the mic, RMS (before any canceller). */
  readonly echoRms: number;
  readonly platform: Platform;
  /** Speaker drive: >1 clips the loud parts (a small speaker turned up). */
  readonly drive: number;
  readonly user?: {
    readonly who: number;
    readonly db: number;
    readonly atS: number;
    readonly absolute?: number;
  };
  readonly change?: { readonly atS: number; readonly delayMs: number; readonly louderDb: number };
}

const LEAD_S = 1;
const TAIL_S = 1.5;

function render(fixture: Fixture, seed: number) {
  const reply = voiceClips[fixture.voice]!;
  const total = Math.round((LEAD_S + reply.length / RATE + TAIL_S) * RATE);
  const start = LEAD_S * RATE;
  const end = start + reply.length;
  const reference = new Float32Array(total);
  const replyRms = rms(reply);
  for (let index = 0; index < reply.length; index++)
    reference[start + index] = (reply[index]! / replyRms) * 0.1;
  // The speaker: soft clipping when driven hard.
  const speaker = reference.map(
    (value) => Math.tanh(fixture.drive * value * 3) / (fixture.drive * 3),
  );
  const distortion = speaker.map((value, index) => value - reference[index]!);
  const rooms = (signal: Float32Array) => {
    const first = roomImpulse({ delayMs: fixture.delayMs, rt60: fixture.rt60, seed });
    if (fixture.change === undefined) return convolve(signal, first);
    const at = start + Math.round(fixture.change.atS * RATE);
    const before = signal.map((value, index) => (index < at ? value : 0));
    const after = signal.map((value, index) => (index >= at ? value : 0));
    const second = roomImpulse({
      delayMs: fixture.change.delayMs,
      rt60: fixture.rt60 * 1.3,
      seed: seed + 7,
    });
    const louder = 10 ** (fixture.change.louderDb / 20);
    const a = convolve(before, first);
    const b = convolve(after, second);
    return a.map((value, index) => value + louder * b[index]!);
  };
  const linear = rooms(reference);
  const nonlinear = rooms(distortion);
  const scale = fixture.echoRms / rms(linear, start, end);
  const rand = random(seed * 31 + 5);
  // Room noise, -60 dBFS, a little coloured.
  const noise = new Float32Array(total);
  let held = 0;
  for (let index = 0; index < total; index++) {
    held = 0.9 * held + 0.1 * gaussian(rand);
    noise[index] = 0.001 * (gaussian(rand) * 0.5 + held * 1.5);
  }
  const user = new Float32Array(total);
  let userStart = -1;
  if (fixture.user !== undefined) {
    const said = userClips[fixture.user.who]!;
    const level = fixture.user.absolute ?? fixture.echoRms * 10 ** (fixture.user.db / 20);
    const saidRms = rms(said);
    userStart = start + Math.round(fixture.user.atS * RATE);
    for (let index = 0; index < said.length && userStart + index < total; index++)
      user[userStart + index] = (said[index]! / saidRms) * level;
  }
  // The platform canceller, per 10 ms frame.
  const mic = new Float32Array(total);
  const resetAt = fixture.change === undefined ? -1 : start + Math.round(fixture.change.atS * RATE);
  let wobble = 0;
  let playedFrames = fixture.platform === "aec" ? 1e9 : 0;
  for (let frame = 0; frame * 160 < total; frame++) {
    const from = frame * 160;
    if (from === resetAt - (resetAt % 160) && fixture.platform === "aec-start") playedFrames = 0;
    let referenceEnergy = 0;
    for (let index = from; index < Math.min(total, from + 160); index++)
      referenceEnergy += reference[index]! ** 2;
    if (referenceEnergy > 1e-6) playedFrames++;
    wobble = 0.8 * wobble + 0.2 * gaussian(rand) * 3;
    const cancelDb =
      fixture.platform === "none" ? 0 : -25 * (1 - Math.exp(-(playedFrames * 0.01) / 0.6)) + wobble;
    const residual = fixture.platform === "none" ? 1 : Math.min(1, 10 ** (cancelDb / 20));
    const distortionLeft = fixture.platform === "none" ? 1 : 0.5;
    for (let index = from; index < Math.min(total, from + 160); index++) {
      const echo = linear[index]! * scale * residual + nonlinear[index]! * scale * distortionLeft;
      const echoNow = Math.abs(linear[index]!) * scale > 0.002;
      const near = fixture.platform !== "none" && echoNow ? 0.7 : 1;
      mic[index] = echo + user[index]! * near + noise[index]!;
    }
  }
  return { mic, reference, start, end, userStart, total };
}

type Candidate = "today" | "b-pbfdaf" | "c-gate" | "b+c";
const CANDIDATES: ReadonlyArray<Candidate> = (process.env.BENCH_ONLY?.split(",") ?? [
  "today",
  "b-pbfdaf",
  "c-gate",
  "b+c",
]) as ReadonlyArray<Candidate>;

interface Outcome {
  /** Stopped the reply while only the voice was playing (s into the reply), or null. */
  readonly falseStop: boolean;
  /** Started a turn on echo in the second after playback ended. */
  readonly echoTurn: boolean;
  /** Latency from the user's first word to the stop, ms; null when missed (or no user). */
  readonly latencyMs: number | null;
  readonly firstStartS?: number;
}

function run(candidate: Candidate, rendered: ReturnType<typeof render>): Outcome {
  const { reference, start, end, userStart, total } = rendered;
  let mic = rendered.mic;
  if (candidate === "b-pbfdaf" || candidate === "b+c") mic = createPbfdaf().process(mic, reference);
  const starts: Array<number> = [];
  let at = 0;
  const detector = createUtteranceDetector({
    ...(tuning === undefined ? {} : { echoTuning: tuning }),
    onSpeechStart: () => starts.push(at),
    onUtterance: () => undefined,
  });
  const withReference = candidate === "c-gate" || candidate === "b+c";
  for (let from = 0; from + CHUNK <= total; from += CHUNK) {
    at = from + CHUNK;
    // The loop's own flag: playing from the clip's first sample until the element ends.
    detector.setPlaying(from + CHUNK > start && from < end);
    if (withReference)
      detector.push(mic.subarray(from, from + CHUNK), reference.subarray(from, from + CHUNK));
    else detector.push(mic.subarray(from, from + CHUNK));
  }
  const userAt = userStart < 0 ? Infinity : userStart;
  const falseStop = starts.some((sample) => sample > start && sample <= Math.min(end, userAt));
  const echoTurn = userStart < 0 && starts.some((sample) => sample > end && sample <= end + RATE);
  const hit = starts.find((sample) => sample > userAt && sample <= userAt + 1.5 * RATE);
  return {
    ...(starts[0] === undefined ? {} : { firstStartS: starts[0] / RATE }),
    falseStop,
    echoTurn,
    latencyMs: hit === undefined || userStart < 0 ? null : ((hit - userStart) / RATE) * 1000,
  };
}

NodeFS.mkdirSync(clipsDir, { recursive: true });
const voiceClips = VOICES.map((voice, index) => clip(voice, REPLIES[index]!, `voice-${voice}`));
const userClips = USERS.map((user, index) => clip(user, INTERRUPTIONS[index]!, `user-${user}`));

const fixtures: Array<Fixture> = [];
const PLATFORMS: ReadonlyArray<Platform> = ["none", "aec-start", "aec"];
// Playback only: voices × delays × rooms × volumes × platform.
for (const platform of PLATFORMS)
  for (let voice = 0; voice < VOICES.length; voice++)
    for (const delayMs of [20, 80, 150, 300])
      for (const rt60 of [0.25, 0.6])
        for (const [echoRms, drive] of [
          [0.15, 1.6],
          [0.04, 1],
        ] as const)
          fixtures.push({ group: "playback only", voice, delayMs, rt60, echoRms, drive, platform });
// Double talk: the user cuts in early (0.8 s) or mid-reply (3 s), 0 to -30 dB under the raw echo.
for (const platform of PLATFORMS)
  for (const voice of [0, 1])
    for (const who of [0, 1])
      for (const db of [0, -10, -20, -30])
        for (const atS of [0.8, 3])
          for (const delayMs of [80, 300])
            fixtures.push({
              group: `user ${db} dB`,
              voice,
              delayMs,
              rt60: 0.4,
              echoRms: 0.15,
              drive: 1.6,
              platform,
              user: { who, db, atS },
            });
// Headset or Bluetooth: little echo (-35 dB leak), 250 ms latency; the user at normal and quiet levels.
for (const platform of ["none", "aec"] as const)
  for (let voice = 0; voice < VOICES.length; voice++) {
    fixtures.push({
      group: "headset, playback only",
      voice,
      delayMs: 250,
      rt60: 0.2,
      echoRms: 0.0018,
      drive: 1,
      platform,
    });
    for (const absolute of [0.05, 0.015])
      fixtures.push({
        group: `headset, user ${absolute === 0.05 ? "normal" : "quiet"}`,
        voice,
        delayMs: 250,
        rt60: 0.2,
        echoRms: 0.0018,
        drive: 1,
        platform,
        user: { who: voice % 2, db: 0, atS: 2, absolute },
      });
  }
// Route or room change at 3 s: 30 ms to 200 ms, 8 dB louder; the canceller starts over.
for (const platform of ["none", "aec-start"] as const)
  for (let voice = 0; voice < VOICES.length; voice++) {
    const change = { atS: 3, delayMs: 200, louderDb: 8 };
    fixtures.push({
      group: "route change, playback only",
      voice,
      delayMs: 30,
      rt60: 0.3,
      echoRms: 0.05,
      drive: 1.2,
      platform,
      change,
    });
    fixtures.push({
      group: "route change, user -10 dB after",
      voice,
      delayMs: 30,
      rt60: 0.3,
      echoRms: 0.05,
      drive: 1.2,
      platform,
      change,
      user: { who: voice % 2, db: -10, atS: 4.5 },
    });
  }

interface Tally {
  fixtures: number;
  falseStops: number;
  echoTurns: number;
  users: number;
  hits: number;
  latencies: Array<number>;
}
const tallies = new Map<string, Tally>();
const tally = (key: string) => {
  let entry = tallies.get(key);
  if (entry === undefined) {
    entry = { fixtures: 0, falseStops: 0, echoTurns: 0, users: 0, hits: 0, latencies: [] };
    tallies.set(key, entry);
  }
  return entry;
};
const began = Date.now();
// BENCH_EVERY=n runs every nth fixture, for quick tuning passes.
const every = Number(process.env.BENCH_EVERY ?? 1);
fixtures.forEach((fixture, index) => {
  if (index % every !== 0) return;
  const rendered = render(fixture, index + 1);
  if (process.env.BENCH_DEBUG === String(index)) {
    // One fixture through the gate alone, chunk by chunk.
    const gate = createEchoGate(tuning === undefined ? {} : { tuning });
    console.log(JSON.stringify(fixture));
    for (let from = 0; from + CHUNK <= rendered.total; from += CHUNK) {
      const verdict = gate.push(
        rendered.mic.subarray(from, from + CHUNK),
        rendered.reference.subarray(from, from + CHUNK),
      );
      const profile = gate.profile();
      console.log(
        `${(from / RATE).toFixed(1)}s mic=${rms(rendered.mic, from, from + CHUNK).toFixed(4)} ref=${rms(rendered.reference, from, from + CHUNK).toFixed(4)} active=${verdict.active} speech=${verdict.speech} echo=${verdict.echoLevel.toFixed(4)} delay=${profile.delayMs} gain≈${(profile.bandGainsDb.reduce((a, b) => a + b, 0) / profile.bandGainsDb.length).toFixed(1)}dB`,
      );
    }
    process.exit(0);
  }
  for (const candidate of CANDIDATES) {
    const outcome = run(candidate, rendered);
    if (process.env.BENCH_LIST === candidate && outcome.falseStop)
      console.log(
        `false stop: #${index} ${fixture.group} ${fixture.platform} delay ${fixture.delayMs} echo ${fixture.echoRms} drive ${fixture.drive} at ${outcome.firstStartS?.toFixed(1)} s`,
      );
    for (const key of [
      `${fixture.group}|${fixture.platform}|${candidate}`,
      `${fixture.group}|all|${candidate}`,
    ]) {
      const entry = tally(key);
      entry.fixtures++;
      if (outcome.falseStop) entry.falseStops++;
      if (outcome.echoTurn) entry.echoTurns++;
      if (fixture.user !== undefined) {
        entry.users++;
        if (outcome.latencyMs !== null) {
          entry.hits++;
          entry.latencies.push(outcome.latencyMs);
        }
      }
    }
  }
});

const percent = (count: number, of: number) =>
  of === 0 ? "–" : `${Math.round((100 * count) / of)}%`;
const median = (values: Array<number>) => {
  if (values.length === 0) return "–";
  const sorted = [...values].sort((a, b) => a - b);
  return `${Math.round(sorted[Math.floor(sorted.length / 2)]!)}`;
};
const groups = [...new Set(fixtures.map((fixture) => fixture.group))];
const lines: Array<string> = [];
lines.push(
  "| Fixtures | Platform AEC | Candidate | n | False stops | Echo turns after | Interruptions caught | Median latency ms |",
);
lines.push("|---|---|---|---:|---:|---:|---:|---:|");
for (const group of groups)
  for (const platform of ["none", "aec-start", "aec", "all"])
    for (const candidate of CANDIDATES) {
      const entry = tallies.get(`${group}|${platform}|${candidate}`);
      if (entry === undefined) continue;
      lines.push(
        `| ${group} | ${platform} | ${candidate} | ${entry.fixtures} | ${percent(entry.falseStops, entry.fixtures)} | ${
          entry.users === 0 ? percent(entry.echoTurns, entry.fixtures) : "–"
        } | ${entry.users === 0 ? "–" : percent(entry.hits, entry.users)} | ${median(entry.latencies)} |`,
      );
    }
const table = lines.join("\n");
console.log(table);
console.log(
  `\n${fixtures.length} fixtures × ${CANDIDATES.length} candidates in ${((Date.now() - began) / 1000).toFixed(1)} s`,
);
NodeFS.writeFileSync(resultsPath, `${table}\n`);
