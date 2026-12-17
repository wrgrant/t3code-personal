import {
  type BehaviourLabel,
  DEFAULT_KEEP_GOING_MS,
  LAB_MIN_PAUSE_MS,
  type TapLabel,
} from "@t3tools/shared/personal/voiceCall";

/**
 * The voice turn lab's labels, from a call's kept audio and what happened on it: speech segments
 * by loudness, every pause of 300 ms or more, and a label for each (taps first, behaviour as the
 * fallback). Pure, so the server, the tests and the replay harness share it. Times are ms on the
 * call's audio clock (0 = its first sample).
 */

export const LAB_SAMPLE_RATE = 16_000;
const FRAME_MS = 50;
const FRAME = (LAB_SAMPLE_RATE * FRAME_MS) / 1000;
/** The live detector's speech bar (`utteranceDetector.ts`): over the room's floor, never below 0.012. */
const MIN_THRESHOLD = 0.012;
const FLOOR_FACTOR = 3;
/** Shorter blips (a click, a cough) aren't speech. */
const MIN_SPEECH_MS = 100;

export interface Span {
  readonly startMs: number;
  readonly endMs: number;
}

/** His speech in the audio, gaps shorter than a pause merged. Gap-filled zeros never count. */
export function speechSegments(pcm: Int16Array, minPauseMs = LAB_MIN_PAUSE_MS): Array<Span> {
  const levels: Array<number> = [];
  for (let at = 0; at + FRAME <= pcm.length; at += FRAME) {
    let energy = 0;
    for (let i = at; i < at + FRAME; i++) energy += (pcm[i]! / 32768) ** 2;
    levels.push(Math.sqrt(energy / FRAME));
  }
  const heard = levels.filter((level) => level > 0).sort((a, b) => a - b);
  const floor = heard.length === 0 ? 0 : heard[Math.floor(heard.length * 0.1)]!;
  const threshold = Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR);
  const spans: Array<Span> = [];
  let start: number | null = null;
  levels.forEach((level, frame) => {
    if (level >= threshold) start ??= frame * FRAME_MS;
    else if (start !== null) {
      spans.push({ startMs: start, endMs: frame * FRAME_MS });
      start = null;
    }
  });
  if (start !== null) spans.push({ startMs: start, endMs: levels.length * FRAME_MS });
  const merged: Array<Span> = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last !== undefined && span.startMs - last.endMs < minPauseMs)
      merged[merged.length - 1] = { startMs: last.startMs, endMs: span.endMs };
    else merged.push(span);
  }
  return merged.filter((span) => span.endMs - span.startMs >= MIN_SPEECH_MS);
}

export interface Reply extends Span {
  /** Its end is a guess from its words (no audio length was known). */
  readonly estimated: boolean;
  readonly text?: string;
}

export interface SentTurn {
  readonly atMs: number;
  readonly text: string;
}

export interface Tap {
  readonly atMs: number;
  readonly source: "tap" | "space";
}

export interface LabelledPause extends Span {
  readonly id: number;
  /** Where his speech resumed, null when the call ended first. */
  readonly nextSpeechMs: number | null;
  readonly label: TapLabel | BehaviourLabel;
  readonly labelSource: "tap" | "behaviour";
  /** Always computed, so tapped calls can check the fallback against taps. */
  readonly behaviour: BehaviourLabel;
  /** The turn's words heard before the pause, when known (the judge's input). */
  readonly soFar?: string;
}

const firstIn = <T>(items: ReadonlyArray<T>, at: (item: T) => number, from: number, to: number) =>
  items.find((item) => at(item) >= from && at(item) < to);

/** How long a reply's words take to say, for engines that don't report its audio (≈150 wpm). */
export function estimateSpeechMs(text: string): number {
  const words = text.split(/\s+/).filter((word) => word !== "").length;
  return 300 + Math.round((words / 2.6) * 1000);
}

/** A send this early before the pause's measured start still belongs to it (frame and clock jitter). */
const SEND_SLACK_MS = 250;

export function behaviourLabel(
  pause: Span & { readonly nextSpeechMs: number | null },
  sends: ReadonlyArray<SentTurn>,
  replies: ReadonlyArray<Reply>,
  keepGoingMs: number,
): BehaviourLabel {
  const until = pause.nextSpeechMs ?? Number.POSITIVE_INFINITY;
  const sent = firstIn(sends, (send) => send.atMs, pause.startMs - SEND_SLACK_MS, until);
  const reply = firstIn(replies, (entry) => entry.startMs, pause.startMs, until);
  if (sent !== undefined) {
    if (reply === undefined) return pause.nextSpeechMs === null ? "unclear" : "wrong-end";
    return pause.nextSpeechMs !== null && pause.nextSpeechMs < reply.endMs ? "cut-in" : "true-end";
  }
  if (
    reply === undefined &&
    pause.nextSpeechMs !== null &&
    pause.nextSpeechMs - pause.startMs <= keepGoingMs
  )
    return "keep-going";
  return "unclear";
}

/** The pause a tap answers: the one he was quiet in, else the next to start within 1.5 s. */
function tappedPause(pauses: ReadonlyArray<Span>, tap: Tap): number {
  const during = pauses.findIndex(
    (pause) => pause.startMs <= tap.atMs + 300 && tap.atMs <= pause.endMs + 300,
  );
  if (during !== -1) return during;
  return pauses.findIndex((pause) => pause.startMs > tap.atMs && pause.startMs - tap.atMs <= 1_500);
}

export interface LabelInput {
  readonly speech: ReadonlyArray<Span>;
  readonly durationMs: number;
  readonly sends: ReadonlyArray<SentTurn>;
  readonly replies: ReadonlyArray<Reply>;
  readonly taps: ReadonlyArray<Tap>;
  /** The words heard so far at each moment of the turn: pause pieces' `soFar`, by time. */
  readonly soFar?: ReadonlyArray<{ readonly atMs: number; readonly text: string }>;
  readonly keepGoingMs?: number;
}

/** Every pause of 300 ms or more, labelled: by taps when the call has any, else by behaviour. */
export function labelPauses(input: LabelInput): Array<LabelledPause> {
  const keepGoingMs = input.keepGoingMs ?? DEFAULT_KEEP_GOING_MS;
  const spans = input.speech.flatMap(
    (segment, index): Array<Span & { nextSpeechMs: number | null }> => {
      const next = input.speech[index + 1];
      const end = next?.startMs ?? input.durationMs;
      if (end - segment.endMs < LAB_MIN_PAUSE_MS) return [];
      return [{ startMs: segment.endMs, endMs: end, nextSpeechMs: next?.startMs ?? null }];
    },
  );
  const tapped = new Set(input.taps.map((tap) => tappedPause(spans, tap)).filter((i) => i >= 0));
  const tapping = input.taps.length > 0;
  return spans.map((span, id) => {
    const behaviour = behaviourLabel(span, input.sends, input.replies, keepGoingMs);
    const soFar = input.soFar
      ?.filter((entry) => entry.atMs <= span.startMs + 1_000 && entry.atMs >= span.startMs - 30_000)
      .at(-1)?.text;
    return {
      id,
      ...span,
      behaviour,
      label: tapping ? (tapped.has(id) ? "reply-now" : "keep-listening") : behaviour,
      labelSource: tapping ? "tap" : "behaviour",
      ...(soFar === undefined ? {} : { soFar }),
    };
  });
}

/** One labelled point in a call kept only as a transcript: arrival times, no audio. */
export interface TextLabel {
  readonly callId: string;
  readonly at: number;
  readonly label: BehaviourLabel;
  /** The turn's words up to this point, what a text judge would have seen. */
  readonly soFar: string;
  readonly timing: "transcript";
}

interface RecordLine {
  readonly at: number;
  readonly speaker: string;
  readonly text: string;
}

const SENT_PREFIX = "Sent to the thread:";

/**
 * Labels a saved call record (`voice-calls/<callId>.json`) from its transcript alone. Its lines
 * carry arrival times and merge deltas within 4 s, so each `you` line is a stretch of speech and
 * each gap between them a pause of unknown length: coarse, but it scores text judges.
 */
export function backLabelRecord(
  record: unknown,
  keepGoingMs = DEFAULT_KEEP_GOING_MS,
): Array<TextLabel> {
  const value = (record ?? {}) as { callId?: unknown; transcript?: unknown };
  if (typeof value.callId !== "string" || !Array.isArray(value.transcript)) return [];
  const callId = value.callId;
  const lines = (value.transcript as Array<RecordLine>).filter(
    (line) => typeof line?.at === "number" && typeof line.text === "string",
  );
  const labels: Array<TextLabel> = [];
  let turn = "";
  lines.forEach((line, index) => {
    const rest = lines.slice(index + 1);
    if (line.speaker === "you") {
      turn = `${turn} ${line.text}`.trim();
      const next = rest.find(
        (entry) =>
          entry.speaker === "you" ||
          entry.text.startsWith(SENT_PREFIX) ||
          entry.speaker === "voice",
      );
      if (next?.speaker === "you" && next.at - line.at <= keepGoingMs)
        labels.push({
          callId,
          at: line.at,
          label: "keep-going",
          soFar: turn,
          timing: "transcript",
        });
      return;
    }
    if (line.speaker !== "call" || !line.text.startsWith(SENT_PREFIX)) return;
    const sent = line.text.slice(SENT_PREFIX.length).trim();
    turn = "";
    const nextYou = rest.find((entry) => entry.speaker === "you");
    const reply = rest.find((entry) => entry.speaker === "voice");
    let label: BehaviourLabel;
    if (reply === undefined || (nextYou !== undefined && nextYou.at < reply.at))
      label = nextYou === undefined ? "unclear" : "wrong-end";
    else
      label =
        nextYou !== undefined && nextYou.at < reply.at + estimateSpeechMs(reply.text)
          ? "cut-in"
          : "true-end";
    labels.push({ callId, at: line.at, label, soFar: sent, timing: "transcript" });
  });
  return labels;
}

const BITRATES: Record<string, ReadonlyArray<number>> = {
  v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES: Record<number, ReadonlyArray<number>> = {
  3: [44_100, 48_000, 32_000],
  2: [22_050, 24_000, 16_000],
  0: [11_025, 12_000, 8_000],
};

/** An MP3's length from its Layer III frame headers; 0 when none are found. */
export function mp3DurationMs(bytes: Uint8Array): number {
  let at = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
    at =
      10 +
      (((bytes[6]! & 0x7f) << 21) |
        ((bytes[7]! & 0x7f) << 14) |
        ((bytes[8]! & 0x7f) << 7) |
        (bytes[9]! & 0x7f));
  let seconds = 0;
  while (at + 4 <= bytes.length) {
    const b1 = bytes[at + 1]!;
    if (bytes[at] !== 0xff || (b1 & 0xe0) !== 0xe0 || ((b1 >> 1) & 3) !== 1) {
      at++;
      continue;
    }
    const version = (b1 >> 3) & 3;
    const rate = RATES[version]?.[(bytes[at + 2]! >> 2) & 3];
    const bitrate = BITRATES[version === 3 ? "v1" : "v2"]![bytes[at + 2]! >> 4];
    if (rate === undefined || bitrate === undefined || bitrate === 0) {
      at++;
      continue;
    }
    const padding = (bytes[at + 2]! >> 1) & 1;
    const samples = version === 3 ? 1152 : 576;
    const size = Math.floor(((samples / 8) * bitrate * 1000) / rate) + padding;
    seconds += samples / rate;
    at += Math.max(1, size);
  }
  return Math.round(seconds * 1000);
}
