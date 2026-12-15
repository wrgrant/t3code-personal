/**
 * A voice call's client side, shared by the web app and the phone: state, call-bar words, and the
 * controller over the fork's routes (apps/server/src/personal/voice/). Each client supplies a
 * `CallPlatform`: route request, microphone, audio link. No credential reaches a client.
 */

/** Which voice layer a call uses, in the order both clients offer them. */
export const VOICE_CALL_ENGINES = ["codex", "local", "openai"] as const;
export type VoiceCallEngine = (typeof VOICE_CALL_ENGINES)[number];

export const VOICE_CALL_ROUTE = "/api/personal/voice/call";
export const VOICE_HANGUP_ROUTE = "/api/personal/voice/hangup";
export const VOICE_LOCAL_ROUTE = "/api/personal/voice/local";
/** Changes a live call's pause before sending; the next turn waits that long. */
export const VOICE_PAUSE_ROUTE = "/api/personal/voice/pause";
/** How often a client reads the server's view of a live call. */
export const VOICE_CALL_REFRESH_MS = 1_500;
/** Speech heard or said within this long counts as "now" for the call bar. */
const SPEECH_FRESH_MS = 1_200;

/**
 * The pause before sending: how long William can be quiet mid-thought before the call sends what
 * he said. Every client offers the same range, in the same steps.
 */
export const PAUSE_MIN_MS = 500;
export const PAUSE_MAX_MS = 3_000;
export const PAUSE_STEP_MS = 250;
export const DEFAULT_PAUSE_MS = 1_500;
export const PAUSE_CHOICES_MS: ReadonlyArray<number> = Array.from(
  { length: (PAUSE_MAX_MS - PAUSE_MIN_MS) / PAUSE_STEP_MS + 1 },
  (_, index) => PAUSE_MIN_MS + index * PAUSE_STEP_MS,
);

/** A pause in range and on a step; anything unreadable is the default. */
export function clampPause(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return DEFAULT_PAUSE_MS;
  const stepped = Math.round(ms / PAUSE_STEP_MS) * PAUSE_STEP_MS;
  return Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, stepped));
}

/** One step longer (+1) or shorter (-1), held at the ends. */
export function stepPause(ms: number, direction: 1 | -1): number {
  return clampPause(clampPause(ms) + direction * PAUSE_STEP_MS);
}

/** A pause as William reads it: "1.5 s", "0.75 s". */
export function formatPause(ms: number): string {
  return `${clampPause(ms) / 1000} s`;
}

/** A thread on one environment; structurally the contracts' `ScopedThreadRef`. */
export interface CallThreadRef<EnvironmentId extends string = string> {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}

export interface CallLine {
  readonly at: number;
  readonly speaker: "you" | "voice" | "call";
  readonly text: string;
}

/** Why a call didn't start; the bar words it. A server refusal carries its own sentence. */
export type CallError =
  | { readonly kind: "microphone" }
  | { readonly kind: "start" }
  | { readonly kind: "server"; readonly message: string };

export interface VoiceCallState<Ref extends CallThreadRef = CallThreadRef> {
  readonly phase: "idle" | "connecting" | "live" | "ended";
  readonly threadRef: Ref | null;
  /** The engine the call runs on, from the moment it starts. */
  readonly callEngine: VoiceCallEngine | null;
  readonly callId: string | null;
  readonly startedAt: number | null;
  readonly muted: boolean;
  /** When the voice last spoke and when William was last heard. */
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
  /** Call pills pinned under a chat header (web only); the host floats one only where none is. */
  readonly inlineBars: number;
}

export const idleVoiceCall: VoiceCallState<never> = {
  phase: "idle",
  threadRef: null,
  callEngine: null,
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

/** What the call bar says, in William's terms: who has the floor right now. */
export type CallStatus =
  | "connecting"
  | "speaking"
  | "listening"
  | "your-turn"
  | "working"
  | "muted";

export function callStatus(state: VoiceCallState<CallThreadRef>, now: number): CallStatus {
  if (state.phase === "connecting") return "connecting";
  if (now - state.voiceAt < SPEECH_FRESH_MS) return "speaking";
  if (state.pending !== null) return "your-turn";
  if (state.muted) return "muted";
  if (now - state.heardAt < SPEECH_FRESH_MS) return "listening";
  return state.working ? "working" : "listening";
}

/** Ends William chose or expected: his hang-up and the idle timeout. */
const NORMAL_ENDS = new Set(["hung-up", "idle"]);

/**
 * The engine of a call that was cut off (a limit, an error, a dropped link), or null. Only a
 * remote engine counts: a cut-off call can continue on the local one.
 */
export function cutOffEngine(state: VoiceCallState<CallThreadRef>): VoiceCallEngine | null {
  if (state.phase !== "ended" || state.error !== null) return null;
  if (state.callEngine === null || state.callEngine === "local") return null;
  if (state.endReason === null || NORMAL_ENDS.has(state.endReason)) return null;
  return state.callEngine;
}

/** Elapsed call time as m:ss. */
export function formatCallTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** One event from the voice layer's `oai-events` data channel. */
export interface VoiceDataEvent {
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

/** What a data-channel event means for the call bar. */
export function classifyVoiceEvent(event: VoiceDataEvent): "voice" | "heard" | "closed" | null {
  if (event.type === undefined) return null;
  if (VOICE_EVENTS.has(event.type)) return "voice";
  if (HEARD_EVENTS.has(event.type)) return "heard";
  if (event.type === "session.closed") return "closed";
  return null;
}

/** The fork route request: JSON in, JSON out; rejects on any failure. */
export type CallRequest<EnvironmentId extends string = string> = (
  environmentId: EnvironmentId,
  route: string,
  init?: {
    readonly method?: "GET" | "POST";
    readonly body?: string;
    readonly timeoutMs?: number;
  },
) => Promise<unknown>;

/** A WebRTC link to the voice layer (Codex or GPT-Live); audio both ways, events on a channel. */
export interface PeerLink {
  /** The local offer, with its ICE candidates gathered. */
  readonly offer: () => Promise<string>;
  readonly accept: (answerSdp: string) => Promise<void>;
  readonly stop: () => void;
}

/** The local engine's routes, as the platform's audio loop calls them. */
export interface LocalVoiceRoutes {
  readonly hear: (pcm: Float32Array) => Promise<void>;
  readonly speech: (after: number) => Promise<ReadonlyArray<LocalSpeechItem>>;
  /** MP3, base64. */
  readonly audio: (id: number) => Promise<string | null>;
}

/** The local engine's running audio loop. */
export interface LocalVoiceHandle {
  readonly stop: () => void;
  /** Changes the pause that ends an utterance, from the next one. */
  readonly setEndSilenceMs?: (ms: number) => void;
}

export interface LocalSpeechItem {
  readonly id: number;
  readonly text: string;
}

/** What a client provides: its route request, microphone and audio links. */
export interface CallPlatform<Microphone, EnvironmentId extends string = string> {
  readonly request: CallRequest<EnvironmentId>;
  readonly microphone: () => Promise<Microphone>;
  readonly releaseMicrophone: (microphone: Microphone) => void;
  readonly setMicrophoneEnabled: (microphone: Microphone, enabled: boolean) => void;
  readonly openPeer: (
    microphone: Microphone,
    handlers: { readonly onEvent: (event: VoiceDataEvent) => void; readonly onFailed: () => void },
  ) => PeerLink;
  readonly openLocal: (
    microphone: Microphone,
    routes: LocalVoiceRoutes,
    handlers: {
      readonly onHeard: () => void;
      readonly onSpeaking: () => void;
      /** The pause that ends an utterance; omitted, the detector's default. */
      readonly endSilenceMs?: number | undefined;
    },
  ) => Promise<LocalVoiceHandle>;
  /** Whether a start failure means the microphone permission was refused. */
  readonly isMicrophoneDenied: (error: unknown) => boolean;
}

/** The smallest store the controller needs; a zustand store fits. */
export interface CallStore<Ref extends CallThreadRef> {
  readonly getState: () => VoiceCallState<Ref>;
  readonly setState: (
    next:
      | Partial<VoiceCallState<Ref>>
      | ((state: VoiceCallState<Ref>) => Partial<VoiceCallState<Ref>>),
  ) => void;
}

interface StartedCall {
  readonly callId: string;
  readonly sdp: string;
}

interface ServerCall {
  readonly live: boolean;
  readonly endReason: string | null;
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  readonly held?: number;
  readonly transcript: ReadonlyArray<CallLine>;
}

export function callStartError(error: unknown, microphoneDenied: boolean): CallError {
  if (microphoneDenied) return { kind: "microphone" };
  if (typeof error === "object" && error !== null && "body" in error) {
    const body = (error as { body?: { error?: string } }).body;
    if (typeof body?.error === "string") return { kind: "server", message: body.error };
  }
  return { kind: "start" };
}

/** Float32 PCM as base64, for a JSON body. */
export function pcmToBase64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** Base64 Float32 PCM back to samples (the phone's native capture sends it this way). */
export function base64ToPcm(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Float32Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 4));
}

export interface VoiceCallController<Ref extends CallThreadRef> {
  /** Starts a call on a thread. Resolves once the call is live or has failed. */
  readonly startCall: (threadRef: Ref) => Promise<void>;
  /** After a cut-off, starts the same thread's call again on the local engine. */
  readonly continueOnLocal: () => Promise<void>;
  /** Hangs up: the server closes the session; the microphone and link are released here. */
  readonly hangUp: () => Promise<void>;
  readonly setMuted: (muted: boolean) => void;
  readonly toggleMute: () => void;
  /**
   * Changes the pause before sending on the live call, from William's next turn: the local
   * engine's detector here, and the server's end-of-turn wait. No call, nothing to do.
   */
  readonly setPause: (ms: number) => Promise<void>;
  /** Clears an ended call's bar. */
  readonly dismissCall: () => void;
  /** Reads the server's state of the live call: agent at work, pending request, transcript, end. */
  readonly refreshCall: () => Promise<void>;
}

/**
 * The call's control flow over a client's platform. `platform` is read per call, so tests can
 * swap it; `onLive` and `onEnd` let a client mirror the call elsewhere (the phone's CallKit call).
 */
export function createVoiceCallController<Ref extends CallThreadRef, Microphone>(input: {
  readonly store: CallStore<Ref>;
  readonly platform: () => CallPlatform<Microphone, Ref["environmentId"]>;
  readonly engine: () => VoiceCallEngine;
  /** The pause, in ms, that ends William's turn; omitted, the server's default applies. */
  readonly endOfTurnMs?: () => number | undefined;
  /** The wall clock, for the call bar's times. */
  readonly now: () => number;
  readonly onLive?: (callId: string) => void;
  readonly onEnd?: (reason: string) => void;
}): VoiceCallController<Ref> {
  const { store } = input;
  interface Connection {
    readonly microphone: Microphone;
    readonly platform: CallPlatform<Microphone, Ref["environmentId"]>;
    readonly environmentId: Ref["environmentId"];
    stop: () => void;
    setEndSilenceMs: (ms: number) => void;
    /** Pause changes go to the server one after another, so the last one wins. */
    pauseSent: Promise<void>;
  }
  let connection: Connection | null = null;
  const idle = idleVoiceCall as VoiceCallState<Ref>;

  const release = () => {
    const current = connection;
    connection = null;
    if (current === null) return;
    current.platform.releaseMicrophone(current.microphone);
    current.stop();
  };

  const end = (reason: string) => {
    const wasActive = connection !== null || store.getState().phase === "live";
    release();
    store.setState((state) =>
      state.phase === "idle" ? state : { phase: "ended", endReason: state.endReason ?? reason },
    );
    if (wasActive) input.onEnd?.(store.getState().endReason ?? reason);
  };

  /**
   * The link closed on its own: the server's reason wins (its idle hangup also closes the link),
   * else the link's own reason, which marks a cut-off.
   */
  const endFromServer = async (current: Connection, fallback: string) => {
    const { callId } = store.getState();
    let reason = fallback;
    if (callId !== null) {
      const call = (await current.platform
        .request(
          current.environmentId,
          `${VOICE_CALL_ROUTE}?callId=${encodeURIComponent(callId)}`,
          {
            timeoutMs: 3_000,
          },
        )
        .catch(() => null)) as ServerCall | null;
      if (call?.endReason) reason = call.endReason;
    }
    if (connection === current) end(reason);
  };

  const live = (callId: string) => {
    store.setState({ phase: "live", callId, startedAt: input.now() });
    input.onLive?.(callId);
  };

  const requestStart = (
    platform: CallPlatform<Microphone, Ref["environmentId"]>,
    threadRef: Ref,
    engine: VoiceCallEngine,
    sdp: string,
    continuesFrom?: VoiceCallEngine,
  ) =>
    platform.request(threadRef.environmentId, VOICE_CALL_ROUTE, {
      method: "POST",
      body: JSON.stringify({
        threadId: threadRef.threadId,
        sdp,
        engine,
        endOfTurnMs: input.endOfTurnMs?.(),
        continuesFrom,
      }),
      timeoutMs: 20_000,
    }) as Promise<StartedCall>;

  const startPeerCall = async (current: Connection, threadRef: Ref, engine: VoiceCallEngine) => {
    const link = current.platform.openPeer(current.microphone, {
      onEvent: (event) => {
        const kind = classifyVoiceEvent(event);
        if (kind === "voice") store.setState({ voiceAt: input.now() });
        else if (kind === "heard") store.setState({ heardAt: input.now() });
        else if (kind === "closed") void endFromServer(current, event.reason ?? "closed");
      },
      onFailed: () => void endFromServer(current, "connection-lost"),
    });
    current.stop = link.stop;
    const offer = await link.offer();
    const answer = await requestStart(current.platform, threadRef, engine, offer);
    if (connection !== current) return;
    await link.accept(answer.sdp);
    live(answer.callId);
  };

  const startLocalCall = async (
    current: Connection,
    threadRef: Ref,
    continuesFrom?: VoiceCallEngine,
  ) => {
    const { platform, environmentId } = current;
    const answer = await requestStart(platform, threadRef, "local", "", continuesFrom);
    if (connection !== current) return;
    const call = `callId=${encodeURIComponent(answer.callId)}`;
    const voice = await platform.openLocal(
      current.microphone,
      {
        hear: async (pcm) => {
          if (store.getState().muted) return;
          await platform.request(environmentId, `${VOICE_LOCAL_ROUTE}/hear?${call}`, {
            method: "POST",
            body: JSON.stringify({ callId: answer.callId, pcm: pcmToBase64(pcm) }),
            timeoutMs: 30_000,
          });
        },
        speech: async (after) =>
          (
            (await platform.request(
              environmentId,
              `${VOICE_LOCAL_ROUTE}/speech?${call}&after=${after}`,
            )) as { items: ReadonlyArray<LocalSpeechItem> }
          ).items,
        audio: async (id) =>
          (
            (await platform.request(environmentId, `${VOICE_LOCAL_ROUTE}/audio?${call}&id=${id}`, {
              timeoutMs: 30_000,
            })) as { mp3?: string }
          ).mp3 ?? null,
      },
      {
        onHeard: () => store.setState({ heardAt: input.now() }),
        onSpeaking: () => store.setState({ voiceAt: input.now() }),
        endSilenceMs: input.endOfTurnMs?.(),
      },
    );
    if (connection !== current) {
      voice.stop();
      return;
    }
    current.stop = voice.stop;
    current.setEndSilenceMs = (ms) => voice.setEndSilenceMs?.(ms);
    live(answer.callId);
  };

  const hangUp = async () => {
    const { callId } = store.getState();
    const current = connection;
    end("hung-up");
    if (callId === null || current === null) return;
    await current.platform
      .request(current.environmentId, VOICE_HANGUP_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId }),
      })
      .catch(() => undefined);
  };

  const startCall = async (
    threadRef: Ref,
    options?: { readonly engine: VoiceCallEngine; readonly continuesFrom: VoiceCallEngine },
  ) => {
    if (store.getState().phase === "connecting") return;
    if (store.getState().phase === "live") await hangUp();
    const { inlineBars } = store.getState();
    const engine = options?.engine ?? input.engine();
    // Before the platform: a client may shape it by the call's engine (the phone's CallKit mode).
    store.setState({ ...idle, inlineBars, phase: "connecting", threadRef, callEngine: engine });
    const platform = input.platform();
    try {
      const microphone = await platform.microphone();
      const current: Connection = {
        microphone,
        platform,
        environmentId: threadRef.environmentId,
        stop: () => undefined,
        setEndSilenceMs: () => undefined,
        pauseSent: Promise.resolve(),
      };
      connection = current;
      if (engine === "local") await startLocalCall(current, threadRef, options?.continuesFrom);
      else await startPeerCall(current, threadRef, engine);
    } catch (error) {
      release();
      store.setState((state) => ({
        ...idle,
        inlineBars: state.inlineBars,
        phase: "ended",
        threadRef,
        error: callStartError(error, platform.isMicrophoneDenied(error)),
      }));
      input.onEnd?.("failed");
    }
  };

  const setMuted = (muted: boolean) => {
    if (connection !== null)
      connection.platform.setMicrophoneEnabled(connection.microphone, !muted);
    store.setState({ muted });
  };

  const setPause = async (ms: number) => {
    const current = connection;
    const { callId, phase } = store.getState();
    if (current === null || callId === null || phase !== "live") return;
    const pause = clampPause(ms);
    current.setEndSilenceMs(pause);
    current.pauseSent = current.pauseSent.then(() =>
      current.platform
        .request(current.environmentId, VOICE_PAUSE_ROUTE, {
          method: "POST",
          body: JSON.stringify({ callId, endOfTurnMs: pause }),
        })
        .then(
          () => undefined,
          () => undefined,
        ),
    );
    await current.pauseSent;
  };

  return {
    startCall: (threadRef) => startCall(threadRef),
    setPause,
    continueOnLocal: async () => {
      const state = store.getState();
      const from = cutOffEngine(state);
      if (from === null || state.threadRef === null) return;
      await startCall(state.threadRef, { engine: "local", continuesFrom: from });
    },
    hangUp,
    setMuted,
    toggleMute: () => setMuted(!store.getState().muted),
    dismissCall: () => {
      release();
      store.setState((state) => ({ ...idle, inlineBars: state.inlineBars }));
    },
    refreshCall: async () => {
      const { callId, phase } = store.getState();
      const current = connection;
      if (phase !== "live" || callId === null || current === null) return;
      const call = (await current.platform
        .request(current.environmentId, `${VOICE_CALL_ROUTE}?callId=${encodeURIComponent(callId)}`)
        .catch(() => null)) as ServerCall | null;
      if (call === null || store.getState().callId !== callId) return;
      store.setState({
        working: call.working,
        pending: call.pending,
        held: call.held ?? 0,
        transcript: call.transcript,
      });
      if (!call.live) {
        store.setState({ endReason: call.endReason });
        end(call.endReason ?? "ended");
      }
    },
  };
}
