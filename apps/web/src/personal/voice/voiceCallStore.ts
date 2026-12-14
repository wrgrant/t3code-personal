import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import { requestMicrophone } from "~/speech/requestMicrophone";
import { type LocalSpeechItem, pcmToBase64, startLocalVoice } from "./localVoice";
import { type VoiceCallEngine, useVoiceCallSettings } from "./voiceCallSettings";

/**
 * The renderer's side of a voice call: the microphone, the audio link to the voice layer (WebRTC
 * for Codex and GPT-Live, utterances and played replies for the local engine), and what the call
 * bar shows. The server (apps/server/src/personal/voice/) holds every credential and relays to the
 * thread. It lives outside React so a call survives moving between threads.
 */
const CALL_ROUTE = "/api/personal/voice/call";
const HANGUP_ROUTE = "/api/personal/voice/hangup";
const LOCAL_ROUTE = "/api/personal/voice/local";
/** Speech heard or said within this long counts as "now" for the call bar. */
const SPEECH_FRESH_MS = 1_200;

export interface CallLine {
  readonly at: number;
  readonly speaker: "you" | "voice" | "call";
  readonly text: string;
}

export interface VoiceCallState {
  readonly phase: "idle" | "connecting" | "live" | "ended";
  readonly threadRef: ScopedThreadRef | null;
  readonly callId: string | null;
  readonly startedAt: number | null;
  readonly muted: boolean;
  /** When the voice last spoke and when William was last heard, from the data channel. */
  readonly voiceAt: number;
  readonly heardAt: number;
  /** The server's view: the agent at work, a request waiting on William, the transcript. */
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  /** Other agents' updates the call holds while William talks. */
  readonly held: number;
  readonly transcript: ReadonlyArray<CallLine>;
  readonly endReason: string | null;
  readonly error: CallError | null;
  /** Call bars shown inline in a composer for the call's thread. */
  readonly inlineBars: number;
}

/** Why a call didn't start; the bar words it. A server refusal carries its own sentence. */
export type CallError =
  | { readonly kind: "microphone" }
  | { readonly kind: "start" }
  | { readonly kind: "server"; readonly message: string };

const idle: VoiceCallState = {
  phase: "idle",
  threadRef: null,
  callId: null,
  startedAt: null,
  muted: false,
  voiceAt: 0,
  heardAt: 0,
  working: false,
  pending: null,
  held: 0,
  transcript: [],
  endReason: null,
  error: null,
  inlineBars: 0,
};

export const useVoiceCallStore = create<VoiceCallState>()(() => idle);

/** What the call bar says, in William's terms: who has the floor right now. */
export type CallStatus =
  | "connecting"
  | "speaking"
  | "listening"
  | "your-turn"
  | "working"
  | "muted";

export function callStatus(state: VoiceCallState, now: number): CallStatus {
  if (state.phase === "connecting") return "connecting";
  if (now - state.voiceAt < SPEECH_FRESH_MS) return "speaking";
  if (state.pending !== null) return "your-turn";
  if (state.muted) return "muted";
  if (now - state.heardAt < SPEECH_FRESH_MS) return "listening";
  return state.working ? "working" : "listening";
}

/** Elapsed call time as m:ss. */
export function formatCallTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

interface Connection {
  readonly microphone: MediaStream;
  readonly environmentId: EnvironmentId;
  /** Closes the audio link: the peer and its audio element, or the local voice. */
  stop: () => void;
}

let connection: Connection | null = null;

/** What a call reaches outside this module: the fork route, the microphone, the peer link. */
export interface VoiceCallTransport {
  readonly request: typeof requestEnvironmentRoute;
  readonly microphone: () => Promise<MediaStream>;
  readonly createPeer: () => RTCPeerConnection;
}

let transport: VoiceCallTransport = {
  request: requestEnvironmentRoute,
  microphone: () => requestMicrophone(""),
  createPeer: () => new RTCPeerConnection(),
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

function release() {
  const current = connection;
  connection = null;
  if (current === null) return;
  current.microphone.getTracks().forEach((track) => track.stop());
  current.stop();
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

interface DataEvent {
  readonly type?: string;
  readonly delta?: string;
  readonly reason?: string;
}

/** The voice is talking or William is heard; GPT-Live and Codex (quicksilver) name these differently. */
const VOICE_EVENTS = new Set([
  "session.output_transcript.delta",
  "output_transcript.added",
  "turn.delta",
]);
const HEARD_EVENTS = new Set(["session.input_transcript.delta", "input_transcript.added"]);

function onDataEvent(event: DataEvent) {
  const now = Date.now();
  if (event.type === undefined) return;
  if (VOICE_EVENTS.has(event.type)) useVoiceCallStore.setState({ voiceAt: now });
  else if (HEARD_EVENTS.has(event.type)) useVoiceCallStore.setState({ heardAt: now });
  else if (event.type === "session.closed") end(event.reason ?? "closed");
}

function callError(error: unknown): CallError {
  if (error instanceof DOMException && error.name === "NotAllowedError")
    return { kind: "microphone" };
  if (typeof error === "object" && error !== null && "body" in error) {
    const body = (error as { body?: { error?: string } }).body;
    if (typeof body?.error === "string") return { kind: "server", message: body.error };
  }
  return { kind: "start" };
}

interface StartedCall {
  readonly callId: string;
  readonly sdp: string;
}

function requestStart(threadRef: ScopedThreadRef, engine: VoiceCallEngine, sdp: string) {
  return transport.request(threadRef.environmentId, CALL_ROUTE, {
    method: "POST",
    body: JSON.stringify({
      threadId: threadRef.threadId,
      sdp,
      engine,
      endOfTurnMs: useVoiceCallSettings.getState().endOfTurnMs,
    }),
    timeoutMs: 20_000,
  }) as Promise<StartedCall>;
}

/** Codex and GPT-Live: audio both ways over WebRTC, their events on the `oai-events` channel. */
async function startPeerCall(
  threadRef: ScopedThreadRef,
  microphone: MediaStream,
  engine: VoiceCallEngine,
) {
  const peer = transport.createPeer();
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.dataset.voiceCallAudio = "";
  document.body.append(audio);
  connection = {
    microphone,
    environmentId: threadRef.environmentId,
    stop: () => {
      peer.close();
      audio.srcObject = null;
      audio.remove();
    },
  };
  const current = connection;
  peer.addEventListener("track", (event) => {
    audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
  });
  for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);
  // The events channel must exist before the offer.
  const channel = peer.createDataChannel("oai-events");
  channel.addEventListener("message", (message) => {
    try {
      onDataEvent(JSON.parse(String(message.data)) as DataEvent);
    } catch {
      // A malformed event changes nothing on the call bar.
    }
  });
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "failed") end("connection-lost");
  });
  await peer.setLocalDescription(await peer.createOffer());
  await gathered(peer);
  const answer = await requestStart(threadRef, engine, peer.localDescription?.sdp ?? "");
  if (connection !== current) return;
  await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  useVoiceCallStore.setState({ phase: "live", callId: answer.callId, startedAt: Date.now() });
}

/** The local engine: the server hears posted utterances and the replies play here. */
async function startLocalCall(threadRef: ScopedThreadRef, microphone: MediaStream) {
  const environmentId = threadRef.environmentId;
  connection = { microphone, environmentId, stop: () => undefined };
  const current = connection;
  const answer = await requestStart(threadRef, "local", "");
  if (connection !== current) return;
  const call = `callId=${encodeURIComponent(answer.callId)}`;
  const voice = await startLocalVoice({
    microphone,
    routes: {
      hear: async (pcm) => {
        if (useVoiceCallStore.getState().muted) return;
        await transport.request(environmentId, `${LOCAL_ROUTE}/hear?${call}`, {
          method: "POST",
          body: JSON.stringify({ callId: answer.callId, pcm: pcmToBase64(pcm) }),
          timeoutMs: 30_000,
        });
      },
      speech: async (after) =>
        (
          (await transport.request(
            environmentId,
            `${LOCAL_ROUTE}/speech?${call}&after=${after}`,
          )) as {
            items: ReadonlyArray<LocalSpeechItem>;
          }
        ).items,
      audio: async (id) =>
        (
          (await transport.request(environmentId, `${LOCAL_ROUTE}/audio?${call}&id=${id}`, {
            timeoutMs: 30_000,
          })) as { mp3?: string }
        ).mp3 ?? null,
    },
    onHeard: () => useVoiceCallStore.setState({ heardAt: Date.now() }),
    onSpeaking: () => useVoiceCallStore.setState({ voiceAt: Date.now() }),
    onError: () => undefined,
  });
  if (connection !== current) {
    voice.stop();
    return;
  }
  current.stop = voice.stop;
  useVoiceCallStore.setState({ phase: "live", callId: answer.callId, startedAt: Date.now() });
}

/** Starts a call on a thread. Resolves once the call is live or has failed. */
export async function startCall(threadRef: ScopedThreadRef): Promise<void> {
  if (useVoiceCallStore.getState().phase === "connecting") return;
  if (useVoiceCallStore.getState().phase === "live") await hangUp();
  const { inlineBars } = useVoiceCallStore.getState();
  useVoiceCallStore.setState({ ...idle, inlineBars, phase: "connecting", threadRef });
  const engine = useVoiceCallSettings.getState().engine;
  try {
    const microphone = await transport.microphone();
    if (engine === "local") await startLocalCall(threadRef, microphone);
    else await startPeerCall(threadRef, microphone, engine);
  } catch (error) {
    release();
    useVoiceCallStore.setState((state) => ({
      ...idle,
      inlineBars: state.inlineBars,
      phase: "ended",
      threadRef,
      error: callError(error),
    }));
  }
}

function end(reason: string) {
  release();
  useVoiceCallStore.setState((state) =>
    state.phase === "idle" ? state : { phase: "ended", endReason: state.endReason ?? reason },
  );
}

/** Hangs up: the server closes the session, and the microphone and link are released here. */
export async function hangUp(): Promise<void> {
  const { callId } = useVoiceCallStore.getState();
  const environmentId = connection?.environmentId;
  end("hung-up");
  if (callId === null || environmentId === undefined) return;
  await transport
    .request(environmentId, HANGUP_ROUTE, {
      method: "POST",
      body: JSON.stringify({ callId }),
    })
    .catch(() => undefined);
}

export function toggleMute() {
  const muted = !useVoiceCallStore.getState().muted;
  for (const track of connection?.microphone.getAudioTracks() ?? []) track.enabled = !muted;
  useVoiceCallStore.setState({ muted });
}

/** Clears an ended call's bar. */
export function dismissCall() {
  release();
  useVoiceCallStore.setState((state) => ({ ...idle, inlineBars: state.inlineBars }));
}

interface ServerCall {
  readonly live: boolean;
  readonly endReason: string | null;
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  readonly held?: number;
  readonly transcript: ReadonlyArray<CallLine>;
}

/** Reads the server's state of the live call: agent at work, pending request, transcript, end. */
export async function refreshCall(): Promise<void> {
  const { callId, phase } = useVoiceCallStore.getState();
  const environmentId = connection?.environmentId;
  if (phase !== "live" || callId === null || environmentId === undefined) return;
  const call = (await transport
    .request(environmentId, `${CALL_ROUTE}?callId=${encodeURIComponent(callId)}`)
    .catch(() => null)) as ServerCall | null;
  if (call === null || useVoiceCallStore.getState().callId !== callId) return;
  useVoiceCallStore.setState({
    working: call.working,
    pending: call.pending,
    held: call.held ?? 0,
    transcript: call.transcript,
  });
  if (!call.live) {
    useVoiceCallStore.setState({ endReason: call.endReason });
    end(call.endReason ?? "ended");
  }
}
