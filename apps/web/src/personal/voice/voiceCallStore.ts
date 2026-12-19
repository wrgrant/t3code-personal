import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  type CallPlatform,
  clampPause,
  createVoiceCallController,
  idleVoiceCall,
  type VoiceCallState as SharedCallState,
} from "@t3tools/shared/personal/voiceCall";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import { requestMicrophone } from "~/speech/requestMicrophone";
import { createCallAudioUpload, VOICE_LAB_AUDIO_ROUTE } from "./callAudioUpload";
import { startLocalVoice, watchSpeech } from "./localVoice";
import {
  DEFAULT_DYNAMIC_TURN,
  DEFAULT_KEEP_CALL_AUDIO,
  DEFAULT_MIC_MODE,
  selectWaitingFeedback,
  type VoiceMicMode,
  useVoiceCallSettings,
} from "./voiceCallSettings";

/**
 * The renderer's platform for the shared voice call (`packages/shared/src/personal/voiceCall/`):
 * the microphone, WebRTC for Codex and GPT-Live, the local engine's worklet and player. The server
 * holds every credential. Outside React, so a call survives moving between threads.
 */
export {
  type CallError,
  type CallLine,
  type CallStatus,
  callStatus,
  cutOffEngine,
  droppedEngine,
  formatCallTime,
} from "@t3tools/shared/personal/voiceCall";

export type VoiceCallState = SharedCallState<ScopedThreadRef>;

export const useVoiceCallStore = create<VoiceCallState>()(() => idleVoiceCall as VoiceCallState);

/** What a call reaches outside this module: the fork route, the microphone, the peer link. */
export interface VoiceCallTransport {
  readonly request: typeof requestEnvironmentRoute;
  readonly microphone: () => Promise<MediaStream>;
  readonly createPeer: () => RTCPeerConnection;
  /** Watches the mic for William's speech on a Codex or OpenAI call; tests stub it out. */
  readonly watchSpeech: (
    microphone: MediaStream,
    onChange: (speaking: boolean) => void,
  ) => Promise<() => void>;
}

let transport: VoiceCallTransport = {
  request: requestEnvironmentRoute,
  microphone: () => requestMicrophone(""),
  createPeer: () => new RTCPeerConnection(),
  // A peer call's mic reaches the server only through this copy, for the voice turn lab.
  watchSpeech: (microphone, onChange) =>
    watchSpeech(
      microphone,
      onChange,
      createCallAudioUpload({
        target: () => {
          const call = useVoiceCallStore.getState();
          const keep = useVoiceCallSettings.getState().keepCallAudio ?? DEFAULT_KEEP_CALL_AUDIO;
          if (!keep || call.muted || call.callId === null || call.threadRef === null) return null;
          return { environmentId: call.threadRef.environmentId, callId: call.callId };
        },
        post: (target, body) =>
          requestEnvironmentRoute(
            target.environmentId as ScopedThreadRef["environmentId"],
            VOICE_LAB_AUDIO_ROUTE,
            { method: "POST", body, timeoutMs: 10_000 },
          ),
      }),
    ),
};

/** Swaps the transport (for tests); disposing clears the call and restores the real one. */
export function replaceVoiceCallTransport(next: Partial<VoiceCallTransport>): Disposable {
  const previous = transport;
  transport = { ...transport, ...next };
  return {
    [Symbol.dispose]() {
      dismissCall();
      transport = previous;
    },
  };
}

/** Waits for ICE gathering, so the offer the server forwards carries its candidates. */
function gathered(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (peer.iceGatheringState !== "complete") return;
      peer.removeEventListener("icegatheringstatechange", done);
      resolve();
    };
    peer.addEventListener("icegatheringstatechange", done);
    // A slow candidate shouldn't hold the call; what has gathered is enough on a local network.
    setTimeout(resolve, 2_000);
  });
}

function browserPlatform(): CallPlatform<MediaStream, ScopedThreadRef["environmentId"]> {
  const current = transport;
  return {
    request: current.request,
    microphone: current.microphone,
    releaseMicrophone: (microphone) => microphone.getTracks().forEach((track) => track.stop()),
    setMicrophoneEnabled: (microphone, enabled) => {
      for (const track of microphone.getAudioTracks()) track.enabled = enabled;
    },
    isMicrophoneDenied: (error) =>
      error instanceof DOMException && error.name === "NotAllowedError",
    openPeer: (microphone, handlers) => {
      const peer = current.createPeer();
      const audio = document.createElement("audio");
      audio.autoplay = true;
      audio.dataset.voiceCallAudio = "";
      document.body.append(audio);
      peer.addEventListener("track", (event) => {
        audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      });
      for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);
      // The events channel must exist before the offer.
      const channel = peer.createDataChannel("oai-events");
      channel.addEventListener("message", (message) => {
        try {
          handlers.onEvent(JSON.parse(String(message.data)));
        } catch {
          // A malformed event changes nothing on the call bar.
        }
      });
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState === "failed") handlers.onFailed();
      });
      return {
        offer: async () => {
          await peer.setLocalDescription(await peer.createOffer());
          await gathered(peer);
          return peer.localDescription?.sdp ?? "";
        },
        accept: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
        connected: () =>
          peer.connectionState === "connected"
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                const onChange = () => {
                  if (peer.connectionState !== "connected") return;
                  peer.removeEventListener("connectionstatechange", onChange);
                  resolve();
                };
                peer.addEventListener("connectionstatechange", onChange);
              }),
        send: (event) => {
          if (channel.readyState !== "open") return false;
          channel.send(JSON.stringify(event));
          return true;
        },
        stop: () => {
          peer.close();
          audio.srcObject = null;
          audio.remove();
        },
      };
    },
    openLocal: (microphone, routes, handlers) =>
      // A failed hear is logged there; the call goes on and William can say it again.
      startLocalVoice({ microphone, routes, ...handlers, onError: () => undefined }),
    watchSpeech: current.watchSpeech,
  };
}

const threadSwitchListeners = new Set<(threadRef: ScopedThreadRef) => void>();

/** Subscribes to server-initiated thread switches (e.g. `voice_call_switch_thread`), returning unsubscribe. */
export function subscribeThreadSwitch(listener: (threadRef: ScopedThreadRef) => void): () => void {
  threadSwitchListeners.add(listener);
  return () => {
    threadSwitchListeners.delete(listener);
  };
}

const controller = createVoiceCallController({
  store: useVoiceCallStore,
  now: Date.now,
  warn: (message, error) => console.warn(`[voice call] ${message}`, error),
  platform: browserPlatform,
  engine: () => useVoiceCallSettings.getState().engine,
  endOfTurnMs: () => useVoiceCallSettings.getState().endOfTurnMs,
  turnCues: () => selectWaitingFeedback(useVoiceCallSettings.getState()) === "cues",
  dynamicTurn: () => useVoiceCallSettings.getState().dynamicTurn ?? DEFAULT_DYNAMIC_TURN,
  micMode: () => useVoiceCallSettings.getState().micMode ?? DEFAULT_MIC_MODE,
  onThreadSwitched: (threadRef) => {
    for (const listener of threadSwitchListeners) listener(threadRef);
  },
});

export const {
  startCall,
  continueOnLocal,
  reconnect,
  hangUp,
  setMuted,
  toggleMute,
  flushAndMute,
  dismissCall,
  dismissHangupError,
  refreshCall,
  setLabelTurns,
  switchThread,
  setFollowLocked,
  endTurn,
  skipSpeech,
} = controller;

/**
 * Global "Send & Mute" action: if live and unmuted, flushes/sends any buffered utterance and mutes;
 * if live and muted, unmutes (or starts talking in push-to-talk mode).
 */
export async function sendAndMute(): Promise<void> {
  const state = useVoiceCallStore.getState();
  if (state.phase !== "live") return;
  if (state.muted) setMuted(false);
  else await flushAndMute();
}

/**
 * Switches between Open mic and Push-to-talk: saved to shared voice settings and applied immediately
 * to any live call (push-to-talk mutes right away; open mic unmutes).
 */
export function setMicMode(mode: VoiceMicMode): void {
  useVoiceCallSettings.setState({ micMode: mode });
  const state = useVoiceCallStore.getState();
  if (state.phase !== "live") return;
  if (mode === "push-to-talk") {
    if (!state.muted) void flushAndMute();
  } else if (state.muted) {
    setMuted(false);
  }
}

/**
 * Sets the pause before sending: saved as the setting, and applied to a live call from William's
 * next turn. Only Settings › Personal changes it.
 */
export function setCallPause(ms: number): Promise<void> {
  const pause = clampPause(ms);
  useVoiceCallSettings.setState({ endOfTurnMs: pause });
  return controller.setPause(pause);
}
