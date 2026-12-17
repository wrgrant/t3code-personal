import {
  createEchoGate,
  ECHO_BANDS,
  ECHO_SAMPLE_RATE,
  type EchoProfile,
} from "@t3tools/shared/personal/voiceCall";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import callWorkletUrl from "./callAudioWorklet.ts?worker&url";

/**
 * Per-output-device echo calibration for local voice calls: stores the measured speaker-to-mic
 * delay and per-band echo gain in localStorage so each call warm-starts its echo gate on that
 * route and keeps adapting from there.
 */

export interface OutputDeviceInfo {
  readonly deviceId: string;
  readonly label: string;
}

export interface StoredEchoProfile {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly measuredAt: number;
  readonly profile: EchoProfile;
  /** Median echo return loss across speech bands, dB (higher means less echo reaches the mic). */
  readonly erlDb: number;
}

interface EchoProfilesState {
  readonly profiles: Readonly<Record<string, StoredEchoProfile>>;
}

const memoryStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

export const useEchoProfiles = create<EchoProfilesState>()(
  persist(
    (): EchoProfilesState => ({
      profiles: {},
    }),
    {
      name: "t3-personal:voice-echo-profiles",
      storage: createJSONStorage(() =>
        typeof localStorage === "undefined" ? memoryStorage : localStorage,
      ),
    },
  ),
);

/** Median echo return loss in dB from a profile's per-band gains (rounded to 0.1 dB). */
export function estimateEchoReturnLossDb(profile: EchoProfile): number {
  if (profile.bandGainsDb.length === 0) return 0;
  const losses = profile.bandGainsDb.map((gainDb) => -gainDb).toSorted((a, b) => a - b);
  const mid = Math.floor(losses.length / 2);
  const median = losses.length % 2 === 1 ? losses[mid]! : (losses[mid - 1]! + losses[mid]!) / 2;
  return Math.round(median * 10) / 10;
}

/** Formats a stored profile for Settings › Personal › Voice calls. */
export function formatEchoProfile(stored: StoredEchoProfile): string {
  const delay =
    stored.profile.delayMs >= 0 ? `${stored.profile.delayMs} ms delay` : "delay adaptive";
  const loss = `${Math.round(stored.erlDb)} dB echo loss`;
  return `${delay} · ${loss}`;
}

export function readEchoProfile(deviceId: string): StoredEchoProfile | null {
  return useEchoProfiles.getState().profiles[deviceId] ?? null;
}

export function saveEchoProfile(stored: StoredEchoProfile): void {
  useEchoProfiles.setState((state) => ({
    profiles: { ...state.profiles, [stored.deviceId]: stored },
  }));
}

export function clearEchoProfile(deviceId: string): void {
  useEchoProfiles.setState((state) => {
    const next = { ...state.profiles };
    delete next[deviceId];
    return { profiles: next };
  });
}

/**
 * Resolves the active audio output device so calibration keys follow headphones vs. external
 * speakers. When Chromium reports a `"default"` entry alongside a specific device sharing the same
 * `groupId`, the specific device ID is used so switching routes selects its own profile.
 */
export async function activeOutputDevice(
  enumerate: (() => Promise<ReadonlyArray<MediaDeviceInfo>>) | undefined = typeof navigator ===
  "undefined"
    ? undefined
    : navigator.mediaDevices?.enumerateDevices?.bind(navigator.mediaDevices),
): Promise<OutputDeviceInfo> {
  if (enumerate === undefined) return { deviceId: "default", label: "" };
  try {
    const devices = await enumerate();
    const outputs = devices.filter((device) => device.kind === "audiooutput");
    const def = outputs.find((device) => device.deviceId === "default");
    if (def !== undefined) {
      const specific =
        def.groupId !== ""
          ? outputs.find(
              (device) => device.deviceId !== "default" && device.groupId === def.groupId,
            )
          : undefined;
      if (specific !== undefined)
        return {
          deviceId: specific.deviceId,
          label: specific.label || def.label.replace(/^Default\s*-\s*/i, ""),
        };
      return {
        deviceId: "default",
        label: def.label.replace(/^Default\s*-\s*/i, ""),
      };
    }
    const first = outputs[0];
    if (first !== undefined) return { deviceId: first.deviceId || "default", label: first.label };
  } catch {
    // Fall back to default when device enumeration is unavailable.
  }
  return { deviceId: "default", label: "" };
}

/**
 * Generates a short (~2.2 s) smooth speech-band calibration sweep (150 Hz–7 kHz logarithmic chirp
 * blended with gentle pink-weighted bursts) so every echo-gate band gets energy without harshness.
 */
export function buildCalibrationProbe(sampleRate = ECHO_SAMPLE_RATE, seconds = 2.2): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  const lead = Math.round(sampleRate * 0.15);
  const tail = Math.round(sampleRate * 0.35);
  const active = Math.max(1, length - lead - tail);
  const f0 = 150;
  const f1 = 7_000;
  const k = Math.log(f1 / f0);
  // Two smooth sweeps back-to-back give the delay estimator clear correlation peaks.
  const half = active / 2;
  for (let i = 0; i < active; i++) {
    const local = i % half;
    const t = local / half;
    const phase = (2 * Math.PI * f0 * (half / sampleRate) * (Math.exp(k * t) - 1)) / k;
    const fade = Math.min(1, local / (sampleRate * 0.03), (half - local) / (sampleRate * 0.03));
    // Modulate slightly so the envelope has speech-like syllabic dips for delay locking.
    const syllabic = 0.65 + 0.35 * Math.sin(2 * Math.PI * 3.5 * (i / sampleRate));
    out[lead + i] = Math.sin(phase) * 0.18 * fade * syllabic;
  }
  return out;
}

export interface EchoMeasureResult {
  readonly stored: StoredEchoProfile;
  readonly learnedFrames: number;
}

/**
 * Interactive "Check echo" calibration (called only when William clicks the button): plays a short
 * sweep through the speakers, captures the mic with the same echo-cancellation constraints as a
 * call, feeds both into the echo gate, and saves the measured delay and per-band echo loss.
 */
export async function measureOutputEcho(options?: {
  readonly signal?: AbortSignal;
}): Promise<EchoMeasureResult> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  try {
    await context.resume().catch(() => undefined);
    await context.audioWorklet.addModule(callWorkletUrl);
    const device = await activeOutputDevice();
    const gate = createEchoGate();
    const probeSamples = buildCalibrationProbe(context.sampleRate);
    const buffer = context.createBuffer(1, probeSamples.length, context.sampleRate);
    buffer.copyToChannel(probeSamples as Float32Array<ArrayBuffer>, 0);

    const micSource = context.createMediaStreamSource(stream);
    const probeSource = context.createBufferSource();
    probeSource.buffer = buffer;
    const node = new AudioWorkletNode(context, "t3-call-audio-capture", {
      numberOfInputs: 2,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    micSource.connect(node, 0, 0);
    probeSource.connect(node, 0, 1);
    probeSource.connect(context.destination);

    node.port.onmessage = ({
      data,
    }: MessageEvent<{ readonly mic: Float32Array; readonly reference: Float32Array }>) => {
      if (data?.mic instanceof Float32Array && data?.reference instanceof Float32Array)
        gate.push(data.mic, data.reference);
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("start");

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        try {
          probeSource.stop();
        } catch {
          // Already stopped.
        }
        reject(new DOMException("Echo check cancelled.", "AbortError"));
      };
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      probeSource.onended = () => {
        options?.signal?.removeEventListener("abort", onAbort);
        // Wait 250 ms for the tail of the echo to arrive at the mic.
        setTimeout(resolve, 250);
      };
      probeSource.start();
    });

    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("stop");
    micSource.disconnect();
    probeSource.disconnect();
    node.disconnect();

    const profile = gate.profile();
    const safeProfile: EchoProfile = {
      delayMs: profile.delayMs,
      bandGainsDb:
        profile.bandGainsDb.length === ECHO_BANDS
          ? profile.bandGainsDb
          : Array.from({ length: ECHO_BANDS }, () => 0),
    };
    const stored: StoredEchoProfile = {
      deviceId: device.deviceId,
      deviceLabel: device.label,
      measuredAt: Date.now(),
      profile: safeProfile,
      erlDb: estimateEchoReturnLossDb(safeProfile),
    };
    saveEchoProfile(stored);
    return { stored, learnedFrames: gate.learnedFrames() };
  } finally {
    for (const track of stream.getAudioTracks()) track.stop();
    await context.close().catch(() => undefined);
  }
}
