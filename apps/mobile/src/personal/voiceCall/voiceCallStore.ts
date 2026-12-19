import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  base64ToPcm,
  type CallPlatform,
  type CallStore,
  createVoiceCallController,
  cutOffEngine,
  DEFAULT_MIC_MODE,
  idleVoiceCall,
  VOICE_CALL_ENGINES,
  VOICE_CALL_REFRESH_MS,
  VOICE_MIC_MODES,
  type VoiceCallEngine,
  type VoiceCallState,
  type VoiceMicMode,
} from "@t3tools/shared/personal/voiceCall";
import { createLocalVoiceLoop } from "@t3tools/shared/personal/voiceCall/localVoiceLoop";
import {
  DEFAULT_WAITING_FEEDBACK,
  resolveWaitingFeedback,
  WAITING_FEEDBACK_MODES,
  waitingFeedbackToFlags,
  type WaitingFeedbackMode,
} from "@t3tools/shared/personal/voiceSettings";
import { AudioModule } from "expo-audio";
import { useSyncExternalStore } from "react";
import { Settings } from "react-native";
import { mediaDevices, type MediaStream, RTCPeerConnection } from "react-native-webrtc";

import { requestEnvironmentRoute } from "../environmentRoute";
import { type AudioRoute, nativeCall } from "./nativeCall";
import { setActiveCall } from "./activeCall";
import { createPauseSetting } from "./pauseSetting";
import { pushVoiceSettings } from "../settings/voiceSettingsSync";

/**
 * The phone's platform for the shared voice call (`packages/shared/src/personal/voiceCall/`):
 * WebRTC straight to the voice layer (only SDP crosses the T3 server), native capture and playback
 * for the local engine, and CallKit around both. Design: the README's `mobileVoiceCall`.
 */
export type PhoneCallState = VoiceCallState<ScopedThreadRef> & {
  /** Whether CallKit carries the call, and where its audio goes. */
  readonly callKit: boolean;
  /** Why CallKit refused the call, shown in the transcript sheet. */
  readonly callKitError: string | null;
  readonly route: AudioRoute | null;
  readonly engine: VoiceCallEngine;
  /** How the mic behaves on a call: open mic or push-to-talk (the shared setting). */
  readonly micMode: VoiceMicMode;
  /** The pause before sending, in ms (0.5–3 s). */
  readonly pauseMs: number;
  /** The words judge the wait: short answers sooner than the pause, trailing thoughts longer (the shared setting). */
  readonly dynamicTurn: boolean;
  /** Spoken turns run at low effort and answer first (the shared setting); off by default. */
  readonly fastAnswers: boolean;
  /** Long or code-heavy replies are spoken as a short summary (the shared setting); on by default. */
  readonly summarizeLongReplies: boolean;
  /** Waiting feedback on a local call (`"off" | "cues" | "reactions"`, the shared setting). */
  readonly waitingFeedback: WaitingFeedbackMode;
};

const ENGINE_KEY = "t3personal.voiceCallEngine";
const MIC_MODE_KEY = "t3personal.voiceCallMicMode";
const DYNAMIC_TURN_KEY = "t3personal.voiceCallDynamicTurn";
const FAST_ANSWERS_KEY = "t3personal.voiceCallFastAnswers";
const SUMMARIZE_LONG_REPLIES_KEY = "t3personal.voiceCallSummarizeLongReplies";
const WAITING_FEEDBACK_KEY = "t3personal.voiceCallWaitingFeedback";

/** Saved on the phone too, so a server without the shared settings keeps the choice; on by default. */
const savedDynamicTurn = () => Settings.get(DYNAMIC_TURN_KEY) !== false;
/** Opt-in: off until turned on here or on the desktop. */
const savedFastAnswers = () => Settings.get(FAST_ANSWERS_KEY) === true;
/** On by default until turned off here or on the desktop. */
const savedSummarizeLongReplies = () => Settings.get(SUMMARIZE_LONG_REPLIES_KEY) !== false;

function savedWaitingFeedback(): WaitingFeedbackMode {
  const saved: unknown = Settings.get(WAITING_FEEDBACK_KEY);
  return WAITING_FEEDBACK_MODES.find((mode) => mode === saved) ?? DEFAULT_WAITING_FEEDBACK;
}

function savedEngine(): VoiceCallEngine {
  const saved: unknown = Settings.get(ENGINE_KEY);
  return VOICE_CALL_ENGINES.find((engine) => engine === saved) ?? "codex";
}

function savedMicMode(): VoiceMicMode {
  const saved: unknown = Settings.get(MIC_MODE_KEY);
  return VOICE_MIC_MODES.find((mode) => mode === saved) ?? DEFAULT_MIC_MODE;
}

const pauseSetting = createPauseSetting({
  load: (key) => Settings.get(key),
  save: (key, value) => Settings.set({ [key]: value }),
  apply: (ms) => {
    store.setState({ pauseMs: ms } as Partial<PhoneCallState>);
    void controller.setPause(ms);
  },
});

/** The call's name in CallKit: the thread's title when it started. */
let callTitle = "";

let state: PhoneCallState = {
  ...(idleVoiceCall as VoiceCallState<ScopedThreadRef>),
  callKit: false,
  callKitError: null,
  route: null,
  engine: savedEngine(),
  micMode: savedMicMode(),
  pauseMs: pauseSetting.read(),
  dynamicTurn: savedDynamicTurn(),
  fastAnswers: savedFastAnswers(),
  summarizeLongReplies: savedSummarizeLongReplies(),
  waitingFeedback: savedWaitingFeedback(),
};
const listeners = new Set<() => void>();

const store: CallStore<ScopedThreadRef> & { getState: () => PhoneCallState } = {
  getState: () => state,
  setState: (next) => {
    const patch = typeof next === "function" ? next(state) : next;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
    syncRefresh();
    syncActiveCall();
  },
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useVoiceCall<T>(select: (state: PhoneCallState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => select(state),
    () => select(state),
  );
}

/** Saves the pause before sending; a live call uses it from William's next turn. */
export function setVoiceCallPause(ms: number) {
  pauseSetting.set(ms);
  pushVoiceSettings();
}

/** Turns dynamic end of turn on or off; it applies from the next call. */
export function setVoiceCallDynamicTurn(enabled: boolean) {
  saveDynamicTurn(enabled);
  pushVoiceSettings();
}

/** Turns fast answers on or off; the server applies it from the next call. */
export function setVoiceCallFastAnswers(enabled: boolean) {
  saveFastAnswers(enabled);
  pushVoiceSettings();
}

/** Turns spoken summaries for long replies on or off; the server applies it from the next call. */
export function setVoiceCallSummarizeLongReplies(enabled: boolean) {
  saveSummarizeLongReplies(enabled);
  pushVoiceSettings();
}

/** Sets waiting feedback mode on local calls (`"off" | "cues" | "reactions"`). */
export function setVoiceCallWaitingFeedback(mode: WaitingFeedbackMode) {
  saveWaitingFeedback(mode);
  pushVoiceSettings();
}

function saveFastAnswers(enabled: boolean) {
  Settings.set({ [FAST_ANSWERS_KEY]: enabled });
  store.setState({ fastAnswers: enabled } as Partial<PhoneCallState>);
}

function saveSummarizeLongReplies(enabled: boolean) {
  Settings.set({ [SUMMARIZE_LONG_REPLIES_KEY]: enabled });
  store.setState({ summarizeLongReplies: enabled } as Partial<PhoneCallState>);
}

function saveWaitingFeedback(mode: WaitingFeedbackMode) {
  Settings.set({ [WAITING_FEEDBACK_KEY]: mode });
  store.setState({ waitingFeedback: mode } as Partial<PhoneCallState>);
}

function saveDynamicTurn(enabled: boolean) {
  Settings.set({ [DYNAMIC_TURN_KEY]: enabled });
  store.setState({ dynamicTurn: enabled } as Partial<PhoneCallState>);
}

export function setVoiceCallEngine(engine: VoiceCallEngine) {
  saveEngine(engine);
  pushVoiceSettings();
}

function saveEngine(engine: VoiceCallEngine) {
  Settings.set({ [ENGINE_KEY]: engine });
  store.setState({ engine } as Partial<PhoneCallState>);
}

/** Switches between Open mic and Push-to-talk; applies immediately to a live call. */
export function setVoiceCallMicMode(mode: VoiceMicMode) {
  saveMicMode(mode);
  pushVoiceSettings();
  if (state.phase !== "live") return;
  if (mode === "push-to-talk") {
    if (!state.muted) void flushAndMute();
  } else if (state.muted) {
    setMuted(false);
  }
}

function saveMicMode(mode: VoiceMicMode) {
  Settings.set({ [MIC_MODE_KEY]: mode });
  store.setState({ micMode: mode } as Partial<PhoneCallState>);
}

/** The voice call settings, as the shared voice settings route carries them. */
export const voiceSettingsNow = () => ({
  engine: state.engine,
  micMode: state.micMode,
  endOfTurnMs: state.pauseMs,
  dynamicTurn: state.dynamicTurn,
  fastAnswers: state.fastAnswers,
  summarizeLongReplies: state.summarizeLongReplies,
  waitingFeedback: state.waitingFeedback,
  ...waitingFeedbackToFlags(state.waitingFeedback),
});

/** Takes the server's shared copy without sending it back. */
export function applyVoiceSettings(settings: {
  readonly engine: VoiceCallEngine;
  readonly micMode?: VoiceMicMode;
  readonly endOfTurnMs: number;
  readonly waitingFeedback?: WaitingFeedbackMode;
  readonly turnCues?: boolean;
  readonly voiceReactions?: boolean;
  readonly dynamicTurn?: boolean;
  readonly fastAnswers?: boolean;
  readonly summarizeLongReplies?: boolean;
}) {
  const feedback = resolveWaitingFeedback(settings, {
    waitingFeedback: state.waitingFeedback,
    ...waitingFeedbackToFlags(state.waitingFeedback),
  });
  if (feedback !== state.waitingFeedback) saveWaitingFeedback(feedback);
  if (settings.dynamicTurn !== undefined && settings.dynamicTurn !== state.dynamicTurn)
    saveDynamicTurn(settings.dynamicTurn);
  if (settings.fastAnswers !== undefined && settings.fastAnswers !== state.fastAnswers)
    saveFastAnswers(settings.fastAnswers);
  if (
    settings.summarizeLongReplies !== undefined &&
    settings.summarizeLongReplies !== state.summarizeLongReplies
  )
    saveSummarizeLongReplies(settings.summarizeLongReplies);
  if (settings.micMode !== undefined && settings.micMode !== state.micMode)
    saveMicMode(settings.micMode);
  if (settings.engine !== state.engine) saveEngine(settings.engine);
  if (settings.endOfTurnMs !== state.pauseMs) pauseSetting.set(settings.endOfTurnMs);
}

/** The microphone: a WebRTC stream for the peer engines; native capture needs none. */
interface PhoneMicrophone {
  readonly stream: MediaStream | null;
}

/** Waits for ICE gathering, so the offer the server forwards carries its candidates. */
function gathered(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === "complete") resolve();
    };
    setTimeout(resolve, 2_000);
  });
}

const MICROPHONE_DENIED = Symbol("microphone-denied");

function phonePlatform(
  engine: VoiceCallEngine,
  title: string,
  ringId: string | null,
): CallPlatform<PhoneMicrophone, ScopedThreadRef["environmentId"]> {
  return {
    request: requestEnvironmentRoute,
    microphone: async () => {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) throw MICROPHONE_DENIED;
      // The system call first: its audio session is the one the call's audio runs in.
      const begun = await nativeCall?.begin(title, engine === "local" ? "local" : "webrtc", ringId);
      store.setState({
        callKit: begun?.callKit === true,
        callKitError: begun?.callKitError ?? null,
        route: nativeCall?.route() ?? null,
      } as Partial<PhoneCallState>);
      if (engine === "local") return { stream: null };
      return { stream: await mediaDevices.getUserMedia({ audio: true, video: false }) };
    },
    releaseMicrophone: (microphone) => {
      for (const track of microphone.stream?.getTracks() ?? []) track.stop();
      microphone.stream?.release();
    },
    setMicrophoneEnabled: (microphone, enabled) => {
      for (const track of microphone.stream?.getAudioTracks() ?? []) track.enabled = enabled;
    },
    isMicrophoneDenied: (error) => error === MICROPHONE_DENIED,
    openPeer: (microphone, handlers) => {
      const peer = new RTCPeerConnection();
      const stream = microphone.stream;
      // The voice's audio track plays through the call's audio session by itself.
      for (const track of stream?.getAudioTracks() ?? []) peer.addTrack(track, stream!);
      // The events channel must exist before the offer.
      const channel = peer.createDataChannel("oai-events");
      channel.onmessage = (message: { readonly data?: unknown }) => {
        try {
          handlers.onEvent(JSON.parse(String(message.data)));
        } catch {
          // A malformed event changes nothing on the call bar.
        }
      };
      const linkUp = new Set<() => void>();
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed") handlers.onFailed();
        if (peer.connectionState !== "connected") return;
        for (const resolve of linkUp) resolve();
        linkUp.clear();
      };
      return {
        offer: async () => {
          await peer.setLocalDescription(await peer.createOffer({}));
          await gathered(peer);
          return peer.localDescription?.sdp ?? "";
        },
        accept: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
        // The audio session is already active (`begin` waits for it), so a connected link plays.
        connected: () =>
          peer.connectionState === "connected"
            ? Promise.resolve()
            : new Promise<void>((resolve) => linkUp.add(resolve)),
        send: (event) => {
          if (channel.readyState !== "open") return false;
          channel.send(JSON.stringify(event));
          return true;
        },
        stop: () => peer.close(),
      };
    },
    openLocal: async (_microphone, routes, handlers) => {
      const native = nativeCall;
      if (native === null) throw new Error("The local engine needs the T3 Personal build.");
      const loop = createLocalVoiceLoop({
        routes,
        player: {
          play: (mp3) => native.play(mp3),
          stop: () => void native.stopPlayback(),
        },
        ...handlers,
      });
      const pcm = native.addListener("onPcm", ({ pcm }) => loop.push(base64ToPcm(pcm)));
      await native.startCapture();
      return {
        stop: () => {
          pcm.remove();
          loop.stop();
        },
        setEndSilenceMs: loop.setEndSilenceMs,
        quietCues: loop.quietCues,
        setMuted: loop.setMuted,
        endTurn: loop.endTurn,
        skip: loop.skip,
      };
    },
  };
}

function syncActiveCall() {
  const { phase, threadRef, startedAt } = state;
  setActiveCall(
    (phase === "connecting" || phase === "live") && threadRef !== null
      ? { threadRef, title: callTitle, startedAt: phase === "live" ? startedAt : null }
      : null,
  );
}
/** The agent's ring the starting call answers; its CallKit call is already up. */
let callRingId: string | null = null;

const controller = createVoiceCallController({
  store,
  now: Date.now,
  warn: (message, error) => console.warn(`[voice call] ${message}`, error),
  // The call's own engine: a call continued after a cut-off runs local whatever the default.
  platform: () => phonePlatform(state.callEngine ?? state.engine, callTitle, callRingId),
  engine: () => state.engine,
  endOfTurnMs: () => state.pauseMs,
  turnCues: () => state.waitingFeedback === "cues",
  dynamicTurn: () => state.dynamicTurn,
  micMode: () => state.micMode,
  onLive: () => {
    void nativeCall?.connected();
    if (state.muted) void nativeCall?.setMuted(true);
    store.setState({ route: nativeCall?.route() ?? null } as Partial<PhoneCallState>);
  },
  onEnd: () => void nativeCall?.finish(),
});

// The car's or lock screen's hang-up and mute buttons.
nativeCall?.addListener("onEnded", () => {
  if (state.phase === "live" || state.phase === "connecting") void controller.hangUp();
});
nativeCall?.addListener("onMuted", ({ muted }) => {
  if (state.muted !== muted) controller.setMuted(muted);
});
nativeCall?.addListener("onAudioActive", ({ route }) =>
  store.setState({ route } as Partial<PhoneCallState>),
);

/**
 * Starts a call on a thread; `title` names it in CallKit (the lock screen, CarPlay). `ringId`
 * answers an agent's ring: the call adopts the answered CallKit call and opens with the ring's
 * reason (README: phoneIncomingCalls).
 */
export async function startCall(
  threadRef: ScopedThreadRef,
  title: string,
  ringId?: string,
): Promise<void> {
  callTitle = title;
  callRingId = ringId ?? null;
  try {
    await controller.startCall(threadRef, { ringId });
  } finally {
    callRingId = null;
  }
}

export const {
  hangUp,
  dismissCall,
  continueOnLocal,
  reconnect,
  setLabelTurns,
  endTurn,
  skipSpeech,
} = controller;

/** The call's phase now, for code outside React (an answered ring checks its call went live). */
export const voiceCallPhase = () => state.phase;

/** Mute from the app; CallKit is told so the car and lock screen agree. */
export function setMuted(muted: boolean) {
  controller.setMuted(muted);
  void nativeCall?.setMuted(muted);
}

/** Flush/send any buffered turn and mute immediately; keeps CallKit in sync. */
export async function flushAndMute() {
  void nativeCall?.setMuted(true);
  await controller.flushAndMute();
}

export function toggleMute() {
  setMuted(!state.muted);
}

// While a call is live, read the server's view of it (agent at work, transcript, the idle
// timeout's end). It runs outside React, so it keeps going with the screen locked: CallKit's
// active audio session keeps the app running.
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let endedTimer: ReturnType<typeof setTimeout> | null = null;
const ENDED_BAR_MS = 4_000;

function syncRefresh() {
  const live = state.phase === "live";
  if (live && refreshTimer === null) {
    refreshTimer = setInterval(() => void controller.refreshCall(), VOICE_CALL_REFRESH_MS);
  } else if (!live && refreshTimer !== null) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  // A normal end clears itself; a failure or a cut-off stays until dismissed, so it can be read.
  const settled = () => state.phase === "ended" && state.error === null && !cutOffEngine(state);
  if (settled() && endedTimer === null) {
    endedTimer = setTimeout(() => {
      endedTimer = null;
      if (settled()) controller.dismissCall();
    }, ENDED_BAR_MS);
  }
}
