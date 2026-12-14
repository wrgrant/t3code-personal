import workletUrl from "~/speech/pcmWorklet.ts?worker&url";

import { createUtteranceDetector } from "./utteranceDetector";
import { useVoiceCallSettings } from "./voiceCallSettings";

/**
 * The local engine's renderer half: finds William's utterances in 16 kHz microphone chunks, posts
 * each one for the server to transcribe, and plays what the voice says, stopping the moment he
 * starts talking over it (barge-in).
 */

export interface LocalSpeechItem {
  readonly id: number;
  readonly text: string;
}

export interface LocalVoiceRoutes {
  readonly hear: (pcm: Float32Array) => Promise<void>;
  readonly speech: (after: number) => Promise<ReadonlyArray<LocalSpeechItem>>;
  /** MP3, base64. */
  readonly audio: (id: number) => Promise<string | null>;
}

export interface LocalVoice {
  readonly stop: () => void;
}

const POLL_MS = 400;

/** Runs the local engine's audio for one call until `stop`. */
export async function startLocalVoice(input: {
  readonly microphone: MediaStream;
  readonly routes: LocalVoiceRoutes;
  readonly onHeard: () => void;
  readonly onSpeaking: () => void;
  readonly onError: (message: string) => void;
}): Promise<LocalVoice> {
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  const source = context.createMediaStreamSource(input.microphone);
  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  source.connect(node);
  const player = new Audio();
  let stopped = false;
  let lastSeen = 0;
  let queue: Array<LocalSpeechItem> = [];
  let playingItem: number | null = null;
  // Items said before the call started (none yet) or already skipped by a barge-in.
  let skipThrough = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const detector = createUtteranceDetector({
    endSilenceMs: useVoiceCallSettings.getState().endOfTurnMs,
    onSpeechStart: () => {
      input.onHeard();
      // Barge-in: William talking stops the voice and drops what it had queued.
      skipThrough = Math.max(lastSeen, playingItem ?? 0);
      queue = [];
      player.pause();
      player.removeAttribute("src");
      playingItem = null;
      detector.setPlaying(false);
    },
    onUtterance: (pcm) => {
      input.onHeard();
      void input.routes.hear(pcm).catch((error: unknown) => {
        input.onError(error instanceof Error ? error.message : String(error));
      });
    },
  });
  node.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
    if (data instanceof Float32Array) detector.push(data);
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  const playNext = async () => {
    if (stopped || playingItem !== null) return;
    const item = queue.shift();
    if (item === undefined) return;
    if (item.id <= skipThrough) return playNext();
    playingItem = item.id;
    const mp3 = await input.routes.audio(item.id).catch(() => null);
    if (stopped || playingItem !== item.id) return;
    if (mp3 === null) {
      playingItem = null;
      return playNext();
    }
    player.src = `data:audio/mpeg;base64,${mp3}`;
    detector.setPlaying(true);
    input.onSpeaking();
    const done = () => {
      if (playingItem !== item.id) return;
      playingItem = null;
      detector.setPlaying(false);
      void playNext();
    };
    player.onended = done;
    player.onerror = done;
    await player.play().catch(done);
  };

  const poll = async () => {
    if (stopped) return;
    const items = await input.routes.speech(lastSeen).catch(() => []);
    for (const item of items) {
      lastSeen = Math.max(lastSeen, item.id);
      if (item.id > skipThrough) queue.push(item);
    }
    if (playingItem !== null) input.onSpeaking();
    void playNext();
    if (!stopped) timer = setTimeout(() => void poll(), POLL_MS);
  };
  void poll();

  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      node.port.postMessage("stop");
      node.disconnect();
      source.disconnect();
      player.pause();
      player.removeAttribute("src");
      void context.close();
    },
  };
}

/** Float32 PCM as base64, for a JSON body. */
export function pcmToBase64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
