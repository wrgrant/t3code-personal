import type { EnvironmentId } from "@t3tools/contracts";
import {
  VOICEPRINT_ENROLL_ROUTE,
  VOICEPRINT_ROUTE,
  type VoiceprintStatus,
} from "@t3tools/shared/personal/voiceSettings";
import { create } from "zustand";

import workletUrl from "~/speech/pcmWorklet.ts?worker&url";
import { requestEnvironmentRoute, requestFirstAnswering } from "../environmentRequest";

export const ENROLL_DURATION_MS = 15_000;

export interface VoiceprintStoreState {
  readonly serverId: EnvironmentId | null;
  readonly status: VoiceprintStatus | null;
  readonly error: string | null;
}

export const useVoiceprintStore = create<VoiceprintStoreState>()(() => ({
  serverId: null,
  status: null,
  error: null,
}));

function isVoiceprintStatus(body: unknown): body is VoiceprintStatus {
  if (typeof body !== "object" || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    typeof record.enrolled === "boolean" &&
    typeof record.sampleCount === "number" &&
    typeof record.modelReady === "boolean" &&
    typeof record.threshold === "number" &&
    typeof record.sensitivity === "string"
  );
}

function float32ToBase64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + CHUNK)));
  }
  return btoa(binary);
}

export async function refreshVoiceprintStatus(
  candidates: ReadonlyArray<EnvironmentId>,
): Promise<VoiceprintStatus | null> {
  if (candidates.length === 0) return null;
  const answer = await requestFirstAnswering(candidates, VOICEPRINT_ROUTE);
  if (answer === null || !isVoiceprintStatus(answer.body)) return null;
  useVoiceprintStore.setState({
    serverId: answer.environmentId,
    status: answer.body,
    error: null,
  });
  return answer.body;
}

export async function enrollVoiceprintAudio(
  serverId: EnvironmentId,
  pcm: Float32Array,
): Promise<VoiceprintStatus> {
  const body = await requestEnvironmentRoute(serverId, VOICEPRINT_ENROLL_ROUTE, {
    method: "POST",
    body: JSON.stringify({ audio: float32ToBase64(pcm) }),
  });
  if (!isVoiceprintStatus(body)) {
    throw new Error("Server returned an unexpected voiceprint response.");
  }
  useVoiceprintStore.setState({ serverId, status: body, error: null });
  return body;
}

export async function clearEnrolledVoiceprint(serverId: EnvironmentId): Promise<VoiceprintStatus> {
  const body = await requestEnvironmentRoute(serverId, VOICEPRINT_ROUTE, {
    method: "DELETE",
  });
  if (!isVoiceprintStatus(body)) {
    throw new Error("Server returned an unexpected voiceprint response.");
  }
  useVoiceprintStore.setState({ serverId, status: body, error: null });
  return body;
}

/**
 * Records ~15 seconds of 16 kHz mono Float32 PCM from the microphone for local voiceprint
 * enrollment. Never plays audio.
 */
export async function recordVoiceprintAudio(options: {
  readonly durationMs?: number;
  readonly onProgress?: (remainingSeconds: number) => void;
  readonly signal?: AbortSignal;
}): Promise<Float32Array> {
  const durationMs = options.durationMs ?? ENROLL_DURATION_MS;
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone recording is unavailable in this browser.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  const chunks: Array<Float32Array> = [];
  let totalSamples = 0;

  const cleanup = () => {
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };

  try {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    await context.audioWorklet.addModule(workletUrl);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
    source.connect(node);

    await new Promise<void>((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        window.clearInterval(tick);
        window.clearTimeout(doneTimer);
        options.signal?.removeEventListener("abort", onAbort);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        node.port.postMessage("stop");
        node.disconnect();
        source.disconnect();
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onAbort = () => finish(new DOMException("Aborted", "AbortError"));
      options.signal?.addEventListener("abort", onAbort, { once: true });

      node.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
        if (data instanceof Float32Array) {
          chunks.push(data);
          totalSamples += data.length;
        }
      };

      options.onProgress?.(Math.ceil(durationMs / 1000));
      const tick = window.setInterval(() => {
        const remainingMs = Math.max(0, durationMs - (Date.now() - startedAt));
        options.onProgress?.(Math.ceil(remainingMs / 1000));
      }, 250);
      const doneTimer = window.setTimeout(() => finish(), durationMs);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      node.port.postMessage("start");
    });

    const combined = new Float32Array(totalSamples);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    return combined;
  } finally {
    cleanup();
  }
}
