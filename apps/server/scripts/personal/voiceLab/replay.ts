// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-random -- a lab script run by hand, not product code.
/**
 * The voice turn lab's replay harness: scores today's turn judge (`turnEnd.ts`, unchanged) and
 * Smart Turn v3.2 against labelled pauses in kept call audio, and writes results.md. Run nice'd:
 *   taskpolicy -b nice node apps/server/scripts/personal/voiceLab/replay.ts [--out file] [--keep-going-ms 6000]
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ort from "onnxruntime-node";

import {
  judgeTurnEnding,
  turnWaitMs,
} from "../../../../../packages/shared/src/personal/voiceCall/turnEnd.ts";
import {
  DEFAULT_KEEP_GOING_MS,
  wantsReply,
} from "../../../../../packages/shared/src/personal/voiceCall/turnLabels.ts";
import { decodeFlac } from "../../../src/personal/voice/lab/flac.ts";
import {
  backLabelRecord,
  LAB_SAMPLE_RATE,
  type LabelledPause,
  labelPauses,
  speechSegments,
  type TextLabel,
} from "../../../src/personal/voice/lab/labels.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const userdata = NodePath.join(NodeOS.homedir(), ".t3", "userdata", "personal");
const LAB_DIR = flag("--lab-dir") ?? NodePath.join(userdata, "voice-lab");
const RECORD_DIR = flag("--records") ?? NodePath.join(userdata, "voice-calls");
const OUT =
  flag("--out") ??
  NodePath.join(
    NodeOS.homedir(),
    "Documents",
    "My vault",
    "outputs",
    "t3-personal-voice-turn-lab",
    "results.md",
  );
const KEEP_GOING_MS = Number(flag("--keep-going-ms") ?? DEFAULT_KEEP_GOING_MS);
const MODEL_URL =
  "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx";
const MODEL_SHA256 = "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f";
const MODEL = NodePath.join(LAB_DIR, "models", "smart-turn-v3.2-cpu.onnx");

const N_FFT = 400;
const HOP = 160;
const N_MELS = 80;
const WINDOW_SAMPLES = 8 * LAB_SAMPLE_RATE;
const FRAMES = WINDOW_SAMPLES / HOP;
const BINS = N_FFT / 2 + 1;

const hzToMel = (hz: number) =>
  hz < 1000 ? (3 * hz) / 200 : 15 + (Math.log(hz / 1000) * 27) / Math.log(6.4);
const melToHz = (mel: number) =>
  mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15));

/** Slaney-scale, Slaney-normalised triangular filters, 201 bins by 80 mels. */
const MEL_FILTERS = (() => {
  const top = hzToMel(LAB_SAMPLE_RATE / 2);
  const edges = Array.from({ length: N_MELS + 2 }, (_, i) => melToHz((top * i) / (N_MELS + 1)));
  const filters = new Float64Array(BINS * N_MELS);
  for (let bin = 0; bin < BINS; bin++) {
    const hz = (bin * (LAB_SAMPLE_RATE / 2)) / (BINS - 1);
    for (let mel = 0; mel < N_MELS; mel++) {
      const down = (hz - edges[mel]!) / (edges[mel + 1]! - edges[mel]!);
      const up = (edges[mel + 2]! - hz) / (edges[mel + 2]! - edges[mel + 1]!);
      const norm = 2 / (edges[mel + 2]! - edges[mel]!);
      filters[bin * N_MELS + mel] = Math.max(0, Math.min(down, up)) * norm;
    }
  }
  return filters;
})();
const HANN = Float64Array.from(
  { length: N_FFT },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT),
);
const COS = Float64Array.from({ length: BINS * N_FFT }, (_, i) =>
  Math.cos((2 * Math.PI * Math.floor(i / N_FFT) * (i % N_FFT)) / N_FFT),
);
const SIN = Float64Array.from({ length: BINS * N_FFT }, (_, i) =>
  Math.sin((2 * Math.PI * Math.floor(i / N_FFT) * (i % N_FFT)) / N_FFT),
);

/** The 8 s before `endSample`, front-padded with zeros, normalised, as an 80 x 800 log-mel. */
export function whisperFeatures(pcm: Float32Array, endSample: number): Float32Array {
  const audio = new Float64Array(WINDOW_SAMPLES);
  const from = Math.max(0, endSample - WINDOW_SAMPLES);
  const part = pcm.subarray(from, endSample);
  audio.set(part, WINDOW_SAMPLES - part.length);
  let mean = 0;
  for (const sample of audio) mean += sample;
  mean /= audio.length;
  let variance = 0;
  for (const sample of audio) variance += (sample - mean) ** 2;
  variance /= audio.length;
  const scale = 1 / Math.sqrt(variance + 1e-7);
  for (let i = 0; i < audio.length; i++) audio[i] = (audio[i]! - mean) * scale;
  // centre=True with reflect padding, then drop the last frame.
  const half = N_FFT / 2;
  const at = (i: number) => {
    let j = i;
    if (j < 0) j = -j;
    if (j >= audio.length) j = 2 * (audio.length - 1) - j;
    return audio[j]!;
  };
  const mel = new Float64Array(N_MELS * FRAMES);
  const frame = new Float64Array(N_FFT);
  const power = new Float64Array(BINS);
  let peak = Number.NEGATIVE_INFINITY;
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < N_FFT; i++) frame[i] = at(f * HOP - half + i) * HANN[i]!;
    for (let k = 0; k < BINS; k++) {
      let re = 0;
      let im = 0;
      const row = k * N_FFT;
      for (let i = 0; i < N_FFT; i++) {
        re += frame[i]! * COS[row + i]!;
        im -= frame[i]! * SIN[row + i]!;
      }
      power[k] = re * re + im * im;
    }
    for (let m = 0; m < N_MELS; m++) {
      let sum = 0;
      for (let k = 0; k < BINS; k++) sum += power[k]! * MEL_FILTERS[k * N_MELS + m]!;
      const value = Math.log10(Math.max(sum, 1e-10));
      mel[m * FRAMES + f] = value;
      if (value > peak) peak = value;
    }
  }
  const out = new Float32Array(mel.length);
  for (let i = 0; i < mel.length; i++) out[i] = (Math.max(mel[i]!, peak - 8) + 4) / 4;
  return out;
}

async function smartTurnModel(): Promise<ort.InferenceSession> {
  if (!NodeFS.existsSync(MODEL)) {
    NodeFS.mkdirSync(NodePath.dirname(MODEL), { recursive: true, mode: 0o700 });
    console.log(`Downloading Smart Turn v3.2 (8.7 MB) to ${MODEL}`);
    const response = await fetch(MODEL_URL);
    if (!response.ok) throw new Error(`Smart Turn download failed: ${response.status}`);
    NodeFS.writeFileSync(MODEL, new Uint8Array(await response.arrayBuffer()));
  }
  const digest = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(MODEL)).digest("hex");
  if (digest !== MODEL_SHA256) throw new Error(`Smart Turn model checksum mismatch: ${digest}`);
  return ort.InferenceSession.create(MODEL, {
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: "sequential",
    graphOptimizationLevel: "all",
  });
}

const inferenceMs: Array<number> = [];
async function pComplete(session: ort.InferenceSession, pcm: Float32Array, endSample: number) {
  const started = performance.now();
  const features = whisperFeatures(pcm, endSample);
  const output = await session.run({
    [session.inputNames[0]!]: new ort.Tensor("float32", features, [1, N_MELS, FRAMES]),
  });
  inferenceMs.push(performance.now() - started);
  return Number((output[session.outputNames[0]!]!.data as Float32Array)[0]);
}

interface Call {
  readonly callId: string;
  readonly engine: string;
  readonly durationMs: number;
  readonly pcm: Float32Array;
  readonly pauses: ReadonlyArray<LabelledPause>;
}

function keptCalls(): Array<Call> {
  if (!NodeFS.existsSync(LAB_DIR)) return [];
  return NodeFS.readdirSync(LAB_DIR).flatMap((name): Array<Call> => {
    const dir = NodePath.join(LAB_DIR, name);
    const timelineFile = NodePath.join(dir, "timeline.json");
    const flacFile = NodePath.join(dir, "audio.flac");
    if (!NodeFS.existsSync(timelineFile) || !NodeFS.existsSync(flacFile)) return [];
    const timeline = JSON.parse(NodeFS.readFileSync(timelineFile, "utf8")) as {
      callId: string;
      engine: string;
      durationMs: number;
      pauses: Array<LabelledPause>;
      speech: Array<{ startMs: number; endMs: number }>;
      sends: Array<{ atMs: number; text: string }>;
      replies: Array<{ startMs: number; endMs: number; estimated: boolean }>;
      taps: Array<{ atMs: number; source: "tap" | "space" }>;
      pieces: Array<{ endMs: number; soFar?: string }>;
    };
    const { pcm } = decodeFlac(NodeFS.readFileSync(flacFile));
    // Relabelled here, so a different --keep-going-ms applies to calls kept before.
    const pauses = labelPauses({
      speech: timeline.speech,
      durationMs: timeline.durationMs,
      sends: timeline.sends,
      replies: timeline.replies,
      taps: timeline.taps,
      soFar: timeline.pieces.flatMap((piece) =>
        piece.soFar === undefined ? [] : [{ atMs: piece.endMs, text: piece.soFar }],
      ),
      keepGoingMs: KEEP_GOING_MS,
    });
    return [
      {
        callId: timeline.callId,
        engine: timeline.engine,
        durationMs: timeline.durationMs,
        pcm: Float32Array.from(pcm, (sample) => sample / 32768),
        pauses,
      },
    ];
  });
}

function readWav(file: string): Float32Array {
  const bytes = NodeFS.readFileSync(file);
  const rate = bytes.readUInt32LE(24);
  let at = 12;
  while (at + 8 < bytes.length && bytes.toString("ascii", at, at + 4) !== "data")
    at += 8 + bytes.readUInt32LE(at + 4);
  const length = bytes.readUInt32LE(at + 4) / 2;
  const source = new Float32Array(length);
  for (let i = 0; i < length; i++) source[i] = bytes.readInt16LE(at + 8 + i * 2) / 32768;
  const out = new Float32Array(Math.floor((length * LAB_SAMPLE_RATE) / rate));
  for (let i = 0; i < out.length; i++) {
    const position = (i * rate) / LAB_SAMPLE_RATE;
    const left = Math.floor(position);
    const right = Math.min(length - 1, left + 1);
    out[i] = source[left]! + (source[right]! - source[left]!) * (position - left);
  }
  return out;
}

/**
 * No kept calls yet: a synthetic call from the bundled read-aloud reference clips. Each clip is
 * cut at its quietest point mid-sentence with 1.2 s of silence inserted (should keep listening),
 * and its end is followed by a send and a reply (should reply). Not William's speech.
 */
function selfTestCall(): Call | null {
  const models = NodePath.join(NodeOS.homedir(), ".t3", "userdata", "speech", "models");
  const clips = NodeFS.existsSync(models)
    ? NodeFS.readdirSync(models)
        .filter((name) => /voice-(female|male)-\d\.wav$/.test(name))
        .map((name) => readWav(NodePath.join(models, name)))
    : [];
  if (clips.length === 0) return null;
  const ms = LAB_SAMPLE_RATE / 1000;
  const parts: Array<Float32Array> = [];
  const sends: Array<{ atMs: number; text: string }> = [];
  const replies: Array<{ startMs: number; endMs: number; estimated: boolean }> = [];
  let cursor = 0;
  const silence = (length: number) => {
    const out = new Float32Array(length * ms);
    for (let i = 0; i < out.length; i++) out[i] = (Math.random() - 0.5) * 0.0004;
    parts.push(out);
    cursor += length;
  };
  silence(1_000);
  for (const clip of clips) {
    const frame = 50 * ms;
    let quietest = Math.floor(clip.length / 2);
    let lowest = Number.POSITIVE_INFINITY;
    for (let at = Math.floor(clip.length * 0.35); at < clip.length * 0.65; at += frame) {
      let energy = 0;
      for (let i = at; i < at + frame; i++) energy += clip[i]! ** 2;
      if (energy < lowest) {
        lowest = energy;
        quietest = at + Math.floor(frame / 2);
      }
    }
    parts.push(clip.subarray(0, quietest));
    cursor += quietest / ms;
    silence(1_200);
    parts.push(clip.subarray(quietest));
    cursor += (clip.length - quietest) / ms;
    sends.push({ atMs: cursor + 600, text: "" });
    replies.push({ startMs: cursor + 1_500, endMs: cursor + 3_000, estimated: false });
    silence(4_000);
  }
  const pcm = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    pcm.set(part, at);
    at += part.length;
  }
  const speech = speechSegments(Int16Array.from(pcm, (sample) => Math.round(sample * 32767)));
  return {
    callId: "self-test",
    engine: "synthetic",
    durationMs: pcm.length / ms,
    pcm,
    pauses: labelPauses({
      speech,
      durationMs: pcm.length / ms,
      sends,
      replies,
      taps: [],
      keepGoingMs: KEEP_GOING_MS,
    }),
  };
}

interface Scored {
  readonly pause: LabelledPause;
  readonly wants: boolean;
  readonly durationMs: number;
  readonly p: number;
}

interface PolicyResult {
  readonly name: string;
  readonly params: string;
  readonly pauses: number;
  readonly cutIns: number;
  readonly cutInsPer10: number;
  readonly cutInShare: number;
  readonly medianMs: number | null;
  readonly p90Ms: number | null;
  readonly missed: number;
}

const quantile = (values: ReadonlyArray<number>, q: number) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};

function score(
  name: string,
  params: string,
  items: ReadonlyArray<Scored>,
  minutes: number,
  wait: (item: Scored) => number,
): PolicyResult {
  let cutIns = 0;
  let continues = 0;
  let missed = 0;
  const delays: Array<number> = [];
  for (const item of items) {
    const ms = wait(item);
    if (!item.wants) {
      continues++;
      if (item.durationMs >= ms) cutIns++;
    } else if (item.durationMs >= ms) delays.push(ms);
    else missed++;
  }
  return {
    name,
    params,
    pauses: items.length,
    cutIns,
    cutInsPer10: minutes === 0 ? 0 : (cutIns / minutes) * 10,
    cutInShare: continues === 0 ? 0 : cutIns / continues,
    medianMs: quantile(delays, 0.5),
    p90Ms: quantile(delays, 0.9),
    missed,
  };
}

const CEILINGS = [1_000, 1_500, 2_000, 3_000];
const THRESHOLDS = [0.5, 0.7, 0.85, 0.95];
const FAST_MS = [300, 500];

function policies(items: ReadonlyArray<Scored>, minutes: number, withText: boolean) {
  const results: Array<PolicyResult> = [];
  for (const ceiling of CEILINGS)
    results.push(score("fixed silence", `${ceiling} ms`, items, minutes, () => ceiling));
  if (withText)
    for (const ceiling of CEILINGS)
      results.push(
        score("judge-current (turnEnd.ts)", `pause ${ceiling} ms`, items, minutes, (item) =>
          turnWaitMs(item.pause.soFar ?? "", ceiling),
        ),
      );
  for (const threshold of THRESHOLDS)
    for (const fast of FAST_MS)
      for (const ceiling of [1_500, 3_000])
        results.push(
          score(
            "smart-turn-v3.2",
            `θ ${threshold}, fast ${fast}, ceiling ${ceiling}`,
            items,
            minutes,
            (item) => (item.p >= threshold ? fast : ceiling),
          ),
        );
  if (withText)
    for (const threshold of THRESHOLDS)
      results.push(
        score(
          "fused (both say done)",
          `θ ${threshold}, fast 500, ceiling 3000`,
          items,
          minutes,
          (item) =>
            item.p >= threshold && judgeTurnEnding(item.pause.soFar ?? "") === "complete"
              ? 500
              : 3_000,
        ),
      );
  return results;
}

const row = (result: PolicyResult) =>
  `| ${result.name} | ${result.params} | ${result.cutInsPer10.toFixed(2)} | ${(result.cutInShare * 100).toFixed(0)}% | ${result.medianMs ?? "–"} | ${result.p90Ms ?? "–"} | ${result.missed} |`;
const TABLE_HEAD =
  "| Scorer | Settings | Wrong cut-ins / 10 min | % of keep-going pauses | Median reply delay (ms) | p90 (ms) | Real ends missed |\n|---|---|---|---|---|---|---|";

/** The best of each scorer at William's operating point: ≤1 wrong cut-in per 10 minutes, fastest. */
function atOperatingPoint(results: ReadonlyArray<PolicyResult>) {
  const names = [...new Set(results.map((result) => result.name))];
  return names.flatMap((name) => {
    const ok = results
      .filter(
        (result) => result.name === name && result.cutInsPer10 <= 1 && result.medianMs !== null,
      )
      .sort((a, b) => a.medianMs! - b.medianMs!);
    return ok.length === 0 ? [] : [ok[0]!];
  });
}

function backLabels(): Array<TextLabel> {
  if (!NodeFS.existsSync(RECORD_DIR)) return [];
  return NodeFS.readdirSync(RECORD_DIR)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try {
        return backLabelRecord(
          JSON.parse(NodeFS.readFileSync(NodePath.join(RECORD_DIR, name), "utf8")),
          KEEP_GOING_MS,
        );
      } catch {
        return [];
      }
    });
}

async function main() {
  const started = new Date();
  let calls = keptCalls();
  const selfTest = calls.length === 0;
  if (selfTest) {
    const fixture = selfTestCall();
    calls = fixture === null ? [] : [fixture];
  }
  const session = await smartTurnModel();
  const scored: Array<Scored> = [];
  const textScored: Array<Scored> = [];
  for (const call of calls)
    for (const pause of call.pauses) {
      const wants = wantsReply(pause.label);
      if (wants === null) continue;
      // Smart Turn sees the speech and the first 200 ms of silence, as a VAD stop hands it over.
      const end = Math.min(
        call.pcm.length,
        Math.round((pause.startMs + 200) * (LAB_SAMPLE_RATE / 1000)),
      );
      const item = {
        pause,
        wants,
        durationMs:
          pause.nextSpeechMs === null ? Number.POSITIVE_INFINITY : pause.endMs - pause.startMs,
        p: await pComplete(session, call.pcm, end),
      };
      scored.push(item);
      if (pause.soFar !== undefined) textScored.push(item);
    }
  const minutes = calls.reduce((sum, call) => sum + call.durationMs, 0) / 60_000;
  const textMinutes =
    calls
      .filter((call) => call.pauses.some((pause) => pause.soFar !== undefined))
      .reduce((sum, call) => sum + call.durationMs, 0) / 60_000;
  const audioResults = policies(scored, minutes, false);
  const textResults = textScored.length === 0 ? [] : policies(textScored, textMinutes, true);

  const labels = backLabels();
  const textCounts = new Map<string, Map<string, number>>();
  for (const label of labels) {
    const verdict = judgeTurnEnding(label.soFar);
    const counts = textCounts.get(label.label) ?? new Map<string, number>();
    counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
    textCounts.set(label.label, counts);
  }
  NodeFS.writeFileSync(
    NodePath.join(LAB_DIR, "backlabels.jsonl"),
    labels.map((label) => JSON.stringify(label)).join("\n") + "\n",
    { mode: 0o600 },
  );

  const byLabel = (items: ReadonlyArray<Scored>) => {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.pause.label, (counts.get(item.pause.label) ?? 0) + 1);
    return [...counts].map(([label, count]) => `${label} ${count}`).join(", ");
  };
  const meanP = (items: ReadonlyArray<Scored>, wants: boolean) => {
    const picked = items.filter((item) => item.wants === wants);
    return picked.length === 0
      ? "–"
      : (picked.reduce((sum, item) => sum + item.p, 0) / picked.length).toFixed(2);
  };
  const sortedMs = [...inferenceMs].sort((a, b) => a - b);

  const report = `# Voice turn lab: replay results

  Run ${started.toISOString()} by \`apps/server/scripts/personal/voiceLab/replay.ts\` (branch \`personal/voice-lab\`). Keep-going window N = ${KEEP_GOING_MS / 1000} s.

  ## Status

  ${
    selfTest
      ? `**No call audio has been kept yet, so this is a self-test on a synthetic fixture, not William's speech.** The fixture is the ${calls[0]?.pauses.length ?? 0}-pause call built from the read-aloud reference clips in \`~/.t3/userdata/speech/models\`: each clip cut at its quietest point mid-sentence with 1.2 s of silence inserted (should keep listening) and its end followed by a send and a reply (should reply). It proves the pipeline end to end (segmentation, labels, Whisper features, Smart Turn, the policies); the numbers say nothing yet about his calls. Today's text judge isn't scored on it, since the fixture has no transcript.`
      : `Scored ${calls.length} kept call${calls.length === 1 ? "" : "s"} (${minutes.toFixed(1)} minutes of audio) from \`${LAB_DIR}\`.`
  }

  - Pauses scored: ${scored.length} (${byLabel(scored)}). Unclear pauses are left out.
  - Smart Turn v3.2 mean P(complete): ${meanP(scored, true)} at pauses that wanted a reply, ${meanP(scored, false)} at pauses where he kept going.
  - Smart Turn compute, features plus inference, one thread, nice'd: median ${(quantile(sortedMs, 0.5) ?? 0).toFixed(0)} ms, p90 ${(quantile(sortedMs, 0.9) ?? 0).toFixed(0)} ms per pause (the feature step is a plain DFT in JS; most of the time).

  ## How to read it

  Each pause of 300 ms or more is labelled. A scorer picks a wait at the pause; if his silence lasts that long it replies. Replying at a pause where he went on is a **wrong cut-in**. At a pause that wanted a reply, the wait is the **reply delay**; a pause he broke before the wait ran out is a **real end missed**. William's operating point is at most 1 wrong cut-in per 10 minutes.

  ## Audio scorers (all scored pauses)

  ${TABLE_HEAD}
  ${audioResults.map(row).join("\n")}

  **At ≤1 wrong cut-in per 10 min:** ${
    atOperatingPoint(audioResults)
      .map((result) => `${result.name} (${result.params}): median ${result.medianMs} ms`)
      .join("; ") || "no scorer reaches it"
  }.

  ## Today's judge against Smart Turn (pauses with the words heard)

  ${
    textResults.length === 0
      ? "No scored pause carries the words heard before it yet (local calls record them), so today's judge isn't scored on audio here."
      : `${textScored.length} pauses with \`soFar\`, ${textMinutes.toFixed(1)} minutes.\n\n${TABLE_HEAD}\n${textResults.map(row).join("\n")}\n\n**At ≤1 wrong cut-in per 10 min:** ${
          atOperatingPoint(textResults)
            .map((result) => `${result.name} (${result.params}): median ${result.medianMs} ms`)
            .join("; ") || "no scorer reaches it"
        }.`
  }

  ## Text-only back-labels (saved call records, no audio)

  ${labels.length} labelled points from ${new Set(labels.map((label) => label.callId)).size} saved calls in \`voice-calls/\`, written to \`${NodePath.join(LAB_DIR, "backlabels.jsonl")}\`. Transcript lines carry arrival times and merge within 4 s, so pause lengths are unknown; this shows how today's judge reads the words at each point (complete waits 0.5 s, unsure 1 s, unfinished the full pause or 3 s).

  | Label | Points | Judge says complete | unsure | unfinished |
  |---|---|---|---|---|
  ${[...textCounts]
    .map(([label, counts]) => {
      const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
      return `| ${label} | ${total} | ${counts.get("complete") ?? 0} | ${counts.get("unsure") ?? 0} | ${counts.get("unfinished") ?? 0} |`;
    })
    .join("\n")}

  A \`wrong-end\` or \`keep-going\` point the judge reads as complete is one where today's judge would reply after 0.5 s of quiet while he was mid-thought.
  `;
  NodeFS.mkdirSync(NodePath.dirname(OUT), { recursive: true });
  NodeFS.writeFileSync(OUT, report);
  console.log(`Wrote ${OUT}`);
  console.log(report);
}

if (import.meta.main) await main();
