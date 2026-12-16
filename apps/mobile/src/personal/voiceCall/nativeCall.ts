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
  /** PushKit gave the phone a (new) VoIP token: register it with the servers. */
  readonly onVoipToken: { readonly token: string };
  /** William answered an agent's ring: start the voice call in its thread. */
  readonly onIncomingAnswered: IncomingRing;
  /** A ring ended unanswered. */
  readonly onIncomingEnded: IncomingRing & { readonly end: "declined" | "missed" };
}

/** An agent's ring, as its VoIP push carried it (README: phoneIncomingCalls). */
export interface IncomingRing {
  readonly ringId: string;
  readonly threadId: string;
  readonly environmentId: string;
  readonly caller: string;
  readonly reason: string;
  readonly decision: string;
}

export interface VoipRegistration {
  readonly token: string;
  readonly apsEnvironment: "production" | "sandbox";
  readonly bundleId: string;
}

export interface AudioRoute {
  readonly output: string;
  readonly input: string;
}

interface Subscription {
  remove(): void;
}

interface T3PersonalCallModule {
  /** With `ringId`, adopts the incoming call William answered for that ring. */
  begin(
    title: string,
    mode: "webrtc" | "local",
    ringId: string | null,
  ): Promise<{ callKit: boolean; callKitError?: string }>;
  voipRegistration(): Promise<VoipRegistration | null>;
  /** Hangs up an answered ring whose call never started; nothing once a call adopted it. */
  endAnsweredRing(ringId: string): Promise<void>;
  /** Rings that ended before JS listened, and an answered ring still waiting for its call. */
  takeIncomingEvents(): Promise<{
    readonly answered?: IncomingRing;
    readonly ended: ReadonlyArray<NativeCallEvents["onIncomingEnded"]>;
  }>;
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
