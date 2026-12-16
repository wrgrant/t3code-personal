import {
  createLocalVoiceLoop,
  type VoicePlayer,
} from "@t3tools/shared/personal/voiceCall/localVoiceLoop";
import {
  createSpeechActivity,
  type LocalTurnCueOptions,
  type LocalVoiceRoutes,
} from "@t3tools/shared/personal/voiceCall";
import workletUrl from "~/speech/pcmWorklet.ts?worker&url";

/**
 * The local engine's renderer half: the shared PCM worklet feeds the shared local voice loop
 * (`packages/shared/src/personal/voiceCall/localVoiceLoop.ts`), and an audio element plays what
 * the voice says.
 */

export interface LocalVoice {
  readonly stop: () => void;
  readonly setEndSilenceMs: (ms: number) => void;
  readonly quietCues: () => void;
}

function audioElementPlayer(): VoicePlayer {
  const player = new Audio();
  let finish: (() => void) | null = null;
  const done = () => {
    const current = finish;
    finish = null;
    current?.();
  };
  return {
    play: (mp3) =>
      new Promise<void>((resolve) => {
        done();
        finish = resolve;
        player.src = `data:audio/mpeg;base64,${mp3}`;
        player.onended = done;
        player.onerror = done;
        player.play().catch(done);
      }),
    stop: () => {
      player.pause();
      player.removeAttribute("src");
      done();
    },
  };
}

/** Runs the local engine's audio for one call until `stop`. */
export async function startLocalVoice(input: {
  readonly microphone: MediaStream;
  readonly routes: LocalVoiceRoutes;
  readonly onHeard: () => void;
  readonly onSpeaking: () => void;
  readonly onError: (message: string) => void;
  readonly endSilenceMs?: number | undefined;
  readonly dynamicTurn?: boolean | undefined;
  readonly cues?: LocalTurnCueOptions | undefined;
}): Promise<LocalVoice> {
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  const source = context.createMediaStreamSource(input.microphone);
  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  source.connect(node);
  const loop = createLocalVoiceLoop({
    routes: input.routes,
    player: audioElementPlayer(),
    onHeard: input.onHeard,
    onSpeaking: input.onSpeaking,
    onError: input.onError,
    endSilenceMs: input.endSilenceMs,
    dynamicTurn: input.dynamicTurn,
    cues: input.cues,
  });
  node.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
    if (data instanceof Float32Array) loop.push(data);
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  return {
    setEndSilenceMs: loop.setEndSilenceMs,
    quietCues: loop.quietCues,
    stop: () => {
      loop.stop();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      node.port.postMessage("stop");
      node.disconnect();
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
): Promise<() => void> {
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  const source = context.createMediaStreamSource(microphone);
  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  source.connect(node);
  const activity = createSpeechActivity({ onChange });
  node.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
    if (data instanceof Float32Array) activity.push(data);
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");
  return () => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("stop");
    node.disconnect();
    source.disconnect();
    void context.close();
  };
}
