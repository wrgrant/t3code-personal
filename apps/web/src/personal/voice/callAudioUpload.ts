import { pcmToBase64 } from "@t3tools/shared/personal/voiceCall";

/**
 * A Codex or OpenAI call's mic for the voice turn lab: the audio goes to the model over WebRTC, so
 * the server never hears it; this streams the same 100 ms chunks the speech watch reads to the
 * fork server, a few seconds at a time, while the call is live, unmuted and the setting is on.
 */

export const VOICE_LAB_AUDIO_ROUTE = "/api/personal/voice/lab/audio";
/** Five seconds a post: few requests, little lost if the window closes. */
const CHUNKS_PER_POST = 50;

export interface CallAudioTarget {
  readonly environmentId: string;
  readonly callId: string;
}

export interface CallAudioUpload {
  readonly push: (chunk: Float32Array) => void;
  readonly stop: () => void;
}

export function createCallAudioUpload(input: {
  /** Where the audio goes now; null while muted, before the call is live, or with the setting off. */
  readonly target: () => CallAudioTarget | null;
  readonly post: (target: CallAudioTarget, body: string) => Promise<unknown>;
  readonly chunksPerPost?: number;
}): CallAudioUpload {
  let chunks: Array<Float32Array> = [];
  let sending: CallAudioTarget | null = null;
  const flush = () => {
    if (sending === null || chunks.length === 0) return;
    const pcm = new Float32Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, at);
      at += chunk.length;
    }
    chunks = [];
    void input
      .post(sending, JSON.stringify({ callId: sending.callId, pcm: pcmToBase64(pcm) }))
      .catch(() => undefined);
  };
  return {
    push: (chunk) => {
      const target = input.target();
      if (target?.callId !== sending?.callId) flush();
      sending = target;
      if (target === null) return;
      chunks.push(chunk);
      if (chunks.length >= (input.chunksPerPost ?? CHUNKS_PER_POST)) flush();
    },
    stop: flush,
  };
}
