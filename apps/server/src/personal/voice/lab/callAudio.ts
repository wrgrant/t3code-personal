// oxlint-disable effecttsgo/node-builtin-import -- appends audio as it arrives and encodes at hang-up, outside any request fiber.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { CALL_AUDIO_CAP_BYTES } from "@t3tools/shared/personal/voiceSettings";
import { DEFAULT_KEEP_GOING_MS, type TurnTap } from "@t3tools/shared/personal/voiceCall";

import { encodeFlac, floatToInt16 } from "./flac.ts";
import {
  estimateSpeechMs,
  LAB_SAMPLE_RATE,
  labelPauses,
  mp3DurationMs,
  type Reply,
  type SentTurn,
  speechSegments,
  type Tap,
} from "./labels.ts";

/**
 * Keeps William's side of each voice call for the turn lab, in `<dir>/<callId>/`: while live,
 * `audio.pcm` (16-bit) and `events.jsonl` grow; at the end they become `audio.flac` and
 * `timeline.json`, aligned to the call record. Never synced or uploaded; capped, oldest pruned.
 */

const MS = LAB_SAMPLE_RATE / 1000;
/** A gap shorter than this between pieces is jitter, not silence: the next piece follows on. */
const GAP_MS = 50;

export interface CallRecordLike {
  readonly callId: string;
  readonly engine: string;
  readonly startedAt: number;
  readonly transcript: ReadonlyArray<{
    readonly at: number;
    readonly speaker: string;
    readonly text: string;
  }>;
}

export interface HeardPiece {
  readonly text: string;
  readonly turn: boolean;
  readonly soFar?: string;
}

type LabEvent =
  | { readonly type: "start"; readonly callId: string; readonly audioStartedAt: number }
  | {
      readonly type: "piece";
      readonly seq: number;
      readonly startMs: number;
      readonly endMs: number;
      readonly continues: boolean;
      readonly text: string;
      readonly soFar?: string;
    }
  | { readonly type: "sent"; readonly atMs: number; readonly text: string }
  | {
      readonly type: "reply";
      readonly startMs: number;
      readonly endMs: number;
      readonly text?: string;
    }
  | ({ readonly type: "playback"; readonly atMs: number } & PlaybackEnd)
  | {
      readonly type: "tap";
      readonly atMs: number;
      readonly clientAt: number;
      readonly source: TurnTap["source"];
      readonly utteranceIds?: ReadonlyArray<string>;
      /** The pieces the server heard since the previous tap. */
      readonly pieceSeqs: ReadonlyArray<number>;
    };

/** One end of playback the client reported (`LocalPlaybackEvent`): why a clip stopped, or never played. */
export interface PlaybackEnd {
  readonly kind: string;
  readonly reason: string;
  readonly itemId?: number | undefined;
  readonly text?: string | undefined;
  readonly playedMs?: number | undefined;
  readonly level?: number | undefined;
  readonly bar?: number | undefined;
  readonly echoGate?: boolean | undefined;
}

interface LiveCall {
  readonly dir: string;
  audioStartedAt: number | null;
  cursor: number;
  seq: number;
  sinceTap: Array<number>;
  turnText: string;
  events: Array<LabEvent>;
  chain: Promise<void>;
}

export interface CallAudioDeps {
  /** `<stateDir>/personal/voice-lab`. */
  readonly dir: string;
  /** Settings › Personal › "Keep call audio for tuning", read at each call's first sound. */
  readonly enabled: () => boolean;
  readonly now: () => number;
  readonly capBytes?: number;
  readonly keepGoingMs?: number;
  readonly onError?: (message: string, cause: unknown) => void;
}

export interface Timeline {
  readonly version: 1;
  readonly callId: string;
  readonly engine: string;
  readonly sampleRate: number;
  readonly audio: "audio.flac";
  /** Epoch ms of the audio's first sample; every `…Ms` below counts from it. */
  readonly audioStartedAt: number;
  /** `audioStartedAt` minus the call record's `startedAt`; a record line is at `line.at - audioStartedAt`. */
  readonly recordOffsetMs: number;
  readonly durationMs: number;
  readonly keepGoingMs: number;
  readonly speech: ReturnType<typeof speechSegments>;
  readonly pauses: ReturnType<typeof labelPauses>;
  readonly sends: ReadonlyArray<SentTurn>;
  readonly replies: ReadonlyArray<Reply>;
  readonly taps: ReadonlyArray<Tap>;
  readonly pieces: ReadonlyArray<Extract<LabEvent, { type: "piece" }>>;
  /** Every end of playback the client reported, with its reason (local engine). */
  readonly playback: ReadonlyArray<Extract<LabEvent, { type: "playback" }>>;
}

const SENT_PREFIX = "Sent to the thread:";

export function makeCallAudioRecorder(deps: CallAudioDeps) {
  /** null: this call is not kept (the setting was off at its first sound). */
  const calls = new Map<string, LiveCall | null>();
  const capBytes = deps.capBytes ?? CALL_AUDIO_CAP_BYTES;
  const keepGoingMs = deps.keepGoingMs ?? DEFAULT_KEEP_GOING_MS;
  let recovered: Promise<void> | null = null;
  const fail = (message: string) => (cause: unknown) => deps.onError?.(message, cause);

  const live = (callId: string): LiveCall | null => {
    const known = calls.get(callId);
    if (known !== undefined) return known;
    if (!deps.enabled() || callId.includes("/") || callId.includes("..")) {
      calls.set(callId, null);
      return null;
    }
    const dir = NodePath.join(deps.dir, callId);
    const call: LiveCall = {
      dir,
      audioStartedAt: null,
      cursor: 0,
      seq: 0,
      sinceTap: [],
      turnText: "",
      events: [],
      chain: NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 }).then(() =>
        NodeFSP.chmod(deps.dir, 0o700),
      ),
    };
    call.chain = call.chain.catch(fail("Call audio folder not made"));
    calls.set(callId, call);
    recovered ??= recover().catch(fail("Call audio recovery failed"));
    return call;
  };

  const queue = (call: LiveCall, run: () => Promise<unknown>) => {
    call.chain = call.chain.then(run).then(() => undefined, fail("Call audio not saved"));
  };

  const record = (call: LiveCall, event: LabEvent) => {
    call.events.push(event);
    queue(call, () =>
      NodeFSP.appendFile(NodePath.join(call.dir, "events.jsonl"), `${JSON.stringify(event)}\n`),
    );
  };

  /** Starts the audio clock at the call's first sound. */
  const clockAt = (call: LiveCall, callId: string, epoch: number) => {
    if (call.audioStartedAt !== null) return;
    call.audioStartedAt = epoch;
    record(call, { type: "start", callId, audioStartedAt: epoch });
  };
  const msOf = (call: LiveCall, epoch: number) => epoch - (call.audioStartedAt ?? epoch);

  /** Places audio ending at `endEpoch` on the call's clock, after a gap or right after the last. */
  const place = (
    call: LiveCall,
    callId: string,
    pcm: Float32Array,
    endEpoch: number,
    follows: boolean,
  ) => {
    const samples = floatToInt16(pcm);
    const startEpoch = endEpoch - samples.length / MS;
    clockAt(call, callId, startEpoch);
    const wanted = Math.round(msOf(call, startEpoch) * MS);
    const gap = follows ? 0 : wanted - call.cursor;
    const pad = gap > GAP_MS * MS ? gap : 0;
    const startMs = (call.cursor + pad) / MS;
    call.cursor += pad + samples.length;
    const bytes = new Uint8Array(pad * 2 + samples.byteLength);
    bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), pad * 2);
    queue(call, () => NodeFSP.appendFile(NodePath.join(call.dir, "audio.pcm"), bytes));
    return { startMs, endMs: call.cursor / MS };
  };

  const lastContinues = new Map<string, boolean>();

  const finalize = async (
    callId: string,
    dir: string,
    events: ReadonlyArray<LabEvent>,
    rec: CallRecordLike | null,
  ) => {
    const start = events.find((event) => event.type === "start");
    const raw = await NodeFSP.readFile(NodePath.join(dir, "audio.pcm")).catch(() => null);
    if (start === undefined || raw === null) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
      return;
    }
    const pcm = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 2));
    await NodeFSP.writeFile(NodePath.join(dir, "audio.flac"), encodeFlac(pcm, LAB_SAMPLE_RATE));
    const audioStartedAt = start.audioStartedAt;
    const engine = rec?.engine ?? (callId.startsWith("local-") ? "local" : "unknown");
    const local = engine === "local";
    const lines = rec?.transcript ?? [];
    const sends: Array<SentTurn> = local
      ? events.flatMap((event) =>
          event.type === "sent" ? [{ atMs: event.atMs, text: event.text }] : [],
        )
      : lines
          .filter((line) => line.speaker === "call" && line.text.startsWith(SENT_PREFIX))
          .map((line) => ({
            atMs: line.at - audioStartedAt,
            text: line.text.slice(SENT_PREFIX.length).trim(),
          }));
    const replies: Array<Reply> = local
      ? events.flatMap((event) =>
          event.type === "reply"
            ? [
                {
                  startMs: event.startMs,
                  endMs: event.endMs,
                  estimated: false,
                  ...(event.text === undefined ? {} : { text: event.text }),
                },
              ]
            : [],
        )
      : lines
          .filter((line) => line.speaker === "voice")
          .map((line) => ({
            startMs: line.at - audioStartedAt,
            endMs: line.at - audioStartedAt + estimateSpeechMs(line.text),
            estimated: true,
            text: line.text,
          }));
    const taps: Array<Tap> = events.flatMap((event) =>
      event.type === "tap" ? [{ atMs: event.atMs, source: event.source }] : [],
    );
    const pieces = events.filter(
      (event): event is Extract<LabEvent, { type: "piece" }> => event.type === "piece",
    );
    const playback = events.filter(
      (event): event is Extract<LabEvent, { type: "playback" }> => event.type === "playback",
    );
    const speech = speechSegments(pcm);
    const durationMs = pcm.length / MS;
    const timeline: Timeline = {
      version: 1,
      callId,
      engine,
      sampleRate: LAB_SAMPLE_RATE,
      audio: "audio.flac",
      audioStartedAt,
      recordOffsetMs: audioStartedAt - (rec?.startedAt ?? audioStartedAt),
      durationMs,
      keepGoingMs,
      speech,
      pauses: labelPauses({
        speech,
        durationMs,
        sends,
        replies,
        taps,
        soFar: pieces.flatMap((piece) =>
          piece.soFar === undefined ? [] : [{ atMs: piece.endMs, text: piece.soFar }],
        ),
        keepGoingMs,
      }),
      sends,
      replies,
      taps,
      pieces,
      playback,
    };
    await NodeFSP.writeFile(
      NodePath.join(dir, "timeline.json"),
      `${JSON.stringify(timeline, null, 2)}\n`,
    );
    await NodeFSP.rm(NodePath.join(dir, "audio.pcm"), { force: true });
    await NodeFSP.rm(NodePath.join(dir, "events.jsonl"), { force: true });
  };

  /** Deletes the oldest kept calls until all fit under the cap; live calls stay. */
  const prune = async () => {
    const names = await NodeFSP.readdir(deps.dir).catch(() => [] as Array<string>);
    const kept: Array<{ dir: string; mtime: number; size: number }> = [];
    for (const name of names) {
      if (calls.get(name)) continue;
      const dir = NodePath.join(deps.dir, name);
      const files = await NodeFSP.readdir(dir).catch(() => null);
      if (files === null || !files.includes("timeline.json")) continue;
      let size = 0;
      for (const file of files)
        size += (await NodeFSP.stat(NodePath.join(dir, file)).catch(() => null))?.size ?? 0;
      const stat = await NodeFSP.stat(NodePath.join(dir, "timeline.json"));
      kept.push({ dir, mtime: stat.mtimeMs, size });
    }
    let total = kept.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of kept.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= capBytes) break;
      await NodeFSP.rm(entry.dir, { recursive: true, force: true });
      total -= entry.size;
    }
  };

  /** Finishes calls a server stop left half-written, from their event logs. */
  const recover = async () => {
    const names = await NodeFSP.readdir(deps.dir).catch(() => [] as Array<string>);
    for (const name of names) {
      if (calls.has(name)) continue;
      const dir = NodePath.join(deps.dir, name);
      const files = await NodeFSP.readdir(dir).catch(() => null);
      if (files === null || !files.includes("audio.pcm") || files.includes("timeline.json"))
        continue;
      const log = await NodeFSP.readFile(NodePath.join(dir, "events.jsonl"), "utf8").catch(
        () => "",
      );
      const events = log
        .split("\n")
        .filter((line) => line.trim() !== "")
        .flatMap((line): Array<LabEvent> => {
          try {
            return [JSON.parse(line) as LabEvent];
          } catch {
            return [];
          }
        });
      await finalize(name, dir, events, null);
    }
  };

  return {
    /** One local-engine piece as heard (`hear`): its audio ended when the request arrived. */
    heard: (
      callId: string,
      pcm: Float32Array,
      continues: boolean,
      receivedAt: number,
      heard: HeardPiece,
    ) => {
      const call = live(callId);
      if (call === null) return;
      const follows = lastContinues.get(callId) === true;
      lastContinues.set(callId, continues);
      const seq = ++call.seq;
      call.sinceTap.push(seq);
      const span = pcm.length === 0 ? null : place(call, callId, pcm, receivedAt, follows);
      clockAt(call, callId, receivedAt);
      const end = span?.endMs ?? msOf(call, receivedAt);
      call.turnText = `${call.turnText} ${heard.text}`.trim();
      record(call, {
        type: "piece",
        seq,
        startMs: span?.startMs ?? end,
        endMs: end,
        continues,
        text: heard.text,
        ...(heard.soFar === undefined ? {} : { soFar: heard.soFar }),
      });
      if (!continues && heard.turn)
        record(call, { type: "sent", atMs: msOf(call, deps.now()), text: call.turnText });
      if (!continues) call.turnText = "";
    },
    /** Mic audio a client streamed itself (a Codex call's WebRTC mic), continuous while unmuted. */
    clientAudio: (callId: string, pcm: Float32Array, receivedAt: number) => {
      const call = live(callId);
      if (call === null || pcm.length === 0) return;
      place(call, callId, pcm, receivedAt, false);
    },
    /** A local reply starting to play now: its MP3 says how long it lasts. */
    reply: (callId: string, mp3: Uint8Array, text?: string) => {
      const call = calls.get(callId);
      if (call === undefined || call === null || call.audioStartedAt === null) return;
      const startMs = msOf(call, deps.now());
      const length = mp3DurationMs(mp3);
      record(call, {
        type: "reply",
        startMs,
        endMs: startMs + (length > 0 ? length : estimateSpeechMs(text ?? "")),
        ...(text === undefined ? {} : { text }),
      });
    },
    /** The client says a clip stopped (or a queued one was dropped or resumed), and why. */
    playback: (callId: string, end: PlaybackEnd, receivedAt: number) => {
      const call = calls.get(callId);
      if (call === undefined || call === null || call.audioStartedAt === null) return;
      const defined = Object.fromEntries(
        Object.entries(end).filter(([, value]) => value !== undefined),
      ) as PlaybackEnd;
      record(call, { type: "playback", atMs: msOf(call, receivedAt), ...defined });
    },
    tap: (tap: TurnTap, receivedAt: number) => {
      const call = live(tap.callId);
      if (call === null) return;
      clockAt(call, tap.callId, receivedAt);
      record(call, {
        type: "tap",
        atMs: msOf(call, receivedAt),
        clientAt: tap.at,
        source: tap.source,
        ...(tap.utteranceIds === undefined ? {} : { utteranceIds: tap.utteranceIds }),
        pieceSeqs: call.sinceTap,
      });
      call.sinceTap = [];
    },
    /** The call ended and its record was saved: encode, label, then prune to the cap. */
    finish: async (rec: CallRecordLike) => {
      const call = calls.get(rec.callId);
      calls.delete(rec.callId);
      lastContinues.delete(rec.callId);
      if (call === undefined || call === null) return;
      await call.chain;
      await finalize(rec.callId, call.dir, call.events, rec).catch(fail("Call audio not finished"));
      await prune().catch(fail("Call audio not pruned"));
    },
    /** Whether a call is being kept (tests, routes). */
    keeping: (callId: string) => Boolean(calls.get(callId)),
    flush: async (callId: string) => {
      await calls.get(callId)?.chain;
    },
  };
}

export type CallAudioRecorder = ReturnType<typeof makeCallAudioRecorder>;
