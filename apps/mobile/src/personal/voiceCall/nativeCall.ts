import { requireOptionalNativeModule } from "expo";

/**
 * The phone's native call (`apps/mobile/modules/t3-personal-call`): CallKit, the call's audio
 * session (car, Bluetooth, speaker), and the local engine's capture and playback. Absent on
 * Android and in builds without the module; a call then runs without CallKit.
 */
export interface NativeCallEvents {
  /** CallKit (or the module itself) activated the audio session. */
  readonly onAudioActive: {
    readonly callKit: boolean;
    readonly route: AudioRoute;
    /** Why CallKit refused the call, when it did (the call runs without the system call UI). */
    readonly callKitError?: string;
  };
  /** The call ended outside the app: the car, the lock screen, a phone call taken. */
  readonly onEnded: { readonly reason: string };
  /** Mute from the car or the lock screen. */
  readonly onMuted: { readonly muted: boolean };
  /** 100 ms of 16 kHz mono Float32 PCM, base64 (local engine only). */
  readonly onPcm: { readonly pcm: string };
}

export interface AudioRoute {
  readonly output: string;
  readonly input: string;
}

interface Subscription {
  remove(): void;
}

interface T3PersonalCallModule {
  begin(
    title: string,
    mode: "webrtc" | "local",
  ): Promise<{ callKit: boolean; callKitError?: string }>;
  connected(): Promise<void>;
  finish(): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  route(): AudioRoute;
  startCapture(): Promise<void>;
  play(mp3: string): Promise<void>;
  stopPlayback(): Promise<void>;
  addListener<Name extends keyof NativeCallEvents>(
    name: Name,
    listener: (event: NativeCallEvents[Name]) => void,
  ): Subscription;
}

export const nativeCall = requireOptionalNativeModule<T3PersonalCallModule>("T3PersonalCall");
