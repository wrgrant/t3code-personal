import { createLocalVoiceLoop } from "@t3tools/shared/personal/voiceCall/localVoiceLoop";
import {
  createSpeechActivity,
  type LocalTurnCueOptions,
  type LocalVoiceRoutes,
  type PlaybackEndEvent,
} from "@t3tools/shared/personal/voiceCall";
import workletUrl from "~/speech/pcmWorklet.ts?worker&url";
import callWorkletUrl from "./callAudioWorklet.ts?worker&url";
import type { CallAudioUpload } from "./callAudioUpload";
import { activeOutputDevice, readEchoProfile } from "./echoCalibration";
import { createElementPlayer } from "./elementPlayer";

/**
 * The local engine's renderer half: the shared PCM worklet feeds the shared local voice loop
 * (`packages/shared/src/personal/voiceCall/localVoiceLoop.ts`), and an audio element plays what
 * the voice says (`elementPlayer.ts`).
 */

export interface LocalVoice {
  readonly stop: () => void;
  readonly setEndSilenceMs: (ms: number) => void;
  readonly quietCues: () => void;
  readonly setMuted: (muted: boolean) => Promise<void> | null;
  readonly endTurn: () => Promise<void>;
  readonly skip: () => void;
}

/**
 * The voice plays from the speakers, so the mic must have the browser's echo cancellation (with
 * its noise suppression and gain control) on: what's left of the voice is then faint, and
 * barge-in's low bar hears William over it. Chromium turns these on for a plain `audio: true`;
 * this makes it explicit and logs what the track runs with, for a live call to check.
 */
async function cancelEcho(microphone: MediaStream): Promise<void> {
  for (const track of microphone.getAudioTracks()) {
    await track
      .applyConstraints({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
      .catch((error: unknown) => console.warn("[voice call] mic processing refused:", error));
    const { echoCancellation, noiseSuppression, autoGainControl } = track.getSettings();
    console.info("[voice call] mic processing", {
      echoCancellation,
      noiseSuppression,
      autoGainControl,
    });
  }
}

/** Runs the local engine's audio for one call until `stop`. */
export async function startLocalVoice(input: {
  readonly microphone: MediaStream;
  readonly routes: LocalVoiceRoutes;
  readonly onHeard: () => void;
  readonly onSpeaking: () => void;
  readonly onSkipped?: () => void;
  readonly onPlaybackEnd?: ((event: PlaybackEndEvent) => void) | undefined;
  readonly onError: (message: string) => void;
  readonly endSilenceMs?: number | undefined;
  readonly dynamicTurn?: boolean | undefined;
  readonly cues?: LocalTurnCueOptions | undefined;
  readonly onPlaybackProblem?: ((problem: string | null) => void) | undefined;
}): Promise<LocalVoice> {
  await cancelEcho(input.microphone);
  const context = new AudioContext();
  void context.resume().catch(() => undefined);
  await context.audioWorklet.addModule(callWorkletUrl);
  const source = context.createMediaStreamSource(input.microphone);
  const audio = new Audio();
  const playback = context.createMediaElementSource(audio);
  playback.connect(context.destination);
  const node = new AudioWorkletNode(context, "t3-call-audio-capture", {
    numberOfInputs: 2,
    numberOfOutputs: 0,
    channelCount: 1,
  });
  source.connect(node, 0, 0);
  playback.connect(node, 0, 1);
  const device = await activeOutputDevice();
  const storedEcho = readEchoProfile(device.deviceId);
  if (storedEcho !== null)
    console.info("[voice call] echo profile", {
      device: storedEcho.deviceLabel,
      delayMs: storedEcho.profile.delayMs,
      erlDb: storedEcho.erlDb,
    });
  const loop = createLocalVoiceLoop({
    routes: {
      ...input.routes,
      // Every end of playback, with its reason, in the console too.
      played: (event) => {
        console.info("[voice call] playback", event);
        input.routes.played?.(event);
      },
    },
    player: createElementPlayer(audio),
    onHeard: input.onHeard,
    onSpeaking: input.onSpeaking,
    ...(input.onSkipped === undefined ? {} : { onSkipped: input.onSkipped }),
    onPlaybackEnd: (event) => {
      console.info("[voice call] playback ended", event);
      input.onPlaybackEnd?.(event);
    },
    onError: (message) => {
      console.error("[voice call] local voice:", message);
      input.onError(message);
    },
    onPlaybackProblem: (problem) => {
      if (problem !== null) console.error("[voice call]", problem);
      input.onPlaybackProblem?.(problem);
    },
    endSilenceMs: input.endSilenceMs,
    dynamicTurn: input.dynamicTurn,
    cues: input.cues,
    echoProfile: storedEcho?.profile,
  });
  node.port.onmessage = ({
    data,
  }: MessageEvent<{ readonly mic: Float32Array; readonly reference: Float32Array }>) => {
    if (data?.mic instanceof Float32Array && data?.reference instanceof Float32Array)
      loop.push(data.mic, data.reference);
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  return {
    setEndSilenceMs: loop.setEndSilenceMs,
    quietCues: loop.quietCues,
    setMuted: loop.setMuted,
    endTurn: loop.endTurn,
    skip: loop.skip,
    stop: () => {
      loop.stop();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      node.port.postMessage("stop");
      node.disconnect();
      playback.disconnect();
      source.disconnect();
      void context.close();
    },
  };
}

/**
 * Watches the mic on a Codex or OpenAI call for William's speech, through the same PCM worklet,
 * so the server can hold his turn while he talks. The audio stays here; only "speaking" or
 * "quiet" leaves.
 */
export async function watchSpeech(
  microphone: MediaStream,
  onChange: (speaking: boolean) => void,
  /** The voice turn lab's copy of the mic (Settings › Personal › Keep call audio for tuning). */
  keep?: CallAudioUpload,
): Promise<() => void> {
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  const source = context.createMediaStreamSource(microphone);
  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  source.connect(node);
  const activity = createSpeechActivity({ onChange });
  node.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
    if (!(data instanceof Float32Array)) return;
    activity.push(data);
    keep?.push(data);
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");
  return () => {
    keep?.stop();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("stop");
    node.disconnect();
    source.disconnect();
    void context.close();
  };
}
