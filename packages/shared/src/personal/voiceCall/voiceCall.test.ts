import { assert } from "@effect/vitest";
import { describe, expect, it, vi } from "vite-plus/test";

import { createLocalVoiceLoop, PLAYBACK_GUARD_MS } from "./localVoiceLoop.ts";
import {
  base64ToPcm,
  type CallPlatform,
  type CallStore,
  type CallThreadRef,
  callStatus,
  clampPause,
  classifyVoiceEvent,
  createVoiceCallController,
  cutOffEngine,
  droppedEngine,
  formatCallTime,
  formatPause,
  idleVoiceCall,
  LINK_UP_WAIT_MS,
  PAUSE_CHOICES_MS,
  pcmToBase64,
  stepPause,
  type VoiceCallState,
  type VoiceDataEvent,
} from "./voiceCall.ts";

const thread: CallThreadRef = { environmentId: "env", threadId: "thread-1" };

function memoryStore(): CallStore<CallThreadRef> {
  let state = idleVoiceCall as VoiceCallState<CallThreadRef>;
  return {
    getState: () => state,
    setState: (next) => {
      state = { ...state, ...(typeof next === "function" ? next(state) : next) };
    },
  };
}

interface Fake {
  readonly calls: Array<{ route: string; body: unknown }>;
  server: {
    live: boolean;
    threadId?: string;
    endReason: string | null;
    working: boolean;
    dropped?: string | null;
    voiceProblem?: string | null;
    labelTurns?: boolean;
  };
  /** Whether the server refuses a reconnect. */
  refuseReconnect: boolean;
  /** Optional custom handler for POST /api/personal/voice/hangup (deferred or refusal). */
  onHangup: (() => Promise<unknown>) | null;
  microphones: number;
  peers: number;
  /** Each peer's stop, in open order. */
  readonly stopped: Array<boolean>;
  speech: ((speaking: boolean) => void) | null;
  watching: boolean;
  events: ((event: VoiceDataEvent) => void) | null;
  failed: (() => void) | null;
  readonly released: Array<string>;
  readonly enabled: Array<boolean>;
  readonly local: { routes: Parameters<CallPlatform<string>["openLocal"]>[1] | null };
  /** The local detector's pause: where it started and each change. */
  readonly silences: Array<number | undefined>;
  /** The turn-cue options the local loop was given, and how often cues were quieted. */
  cues: Parameters<CallPlatform<string>["openLocal"]>[2]["cues"] | null;
  quieted: number;
  /** The local loop's playback problem report. */
  playbackProblem: ((problem: string | null) => void) | null;
  /** Connects the newest peer's audio link, when the fake holds it (`holdLink`). */
  linkUp: (() => void) | null;
  /** Events sent over the peer's `oai-events` data channel. */
  readonly peerSent: Array<Record<string, unknown>>;
  /** Whether the fake peer's `oai-events` data channel is open. */
  peerChannelOpen: boolean;
  /** Routes in the order the local loop's flush and the server saw them ("flush", then routes). */
  order: Array<string>;
}

function fakePlatform(
  options: { deny?: boolean; refuse?: string; holdLink?: boolean; noLab?: boolean } = {},
) {
  const fake: Fake = {
    calls: [],
    server: { live: true, endReason: null, working: false },
    refuseReconnect: false,
    onHangup: null,
    microphones: 0,
    peers: 0,
    stopped: [],
    speech: null,
    watching: false,
    events: null,
    failed: null,
    released: [],
    enabled: [],
    local: { routes: null },
    silences: [],
    cues: null,
    quieted: 0,
    playbackProblem: null,
    linkUp: null,
    peerSent: [],
    peerChannelOpen: true,
    order: [],
  };
  const platform: CallPlatform<string> = {
    request: async (_env, route, init) => {
      fake.calls.push({
        route,
        body: init?.body === undefined ? undefined : JSON.parse(init.body),
      });
      fake.order.push(route);
      if (route === "/api/personal/voice/lab/tap" && options.noLab === true)
        throw Object.assign(new Error("404"), { status: 404 });
      if (route === "/api/personal/voice/call" && init?.method === "POST") {
        if (options.refuse !== undefined) throw { body: { error: options.refuse } };
        return { callId: "call-1", sdp: "answer" };
      }
      if (route.startsWith("/api/personal/voice/call?"))
        return {
          ...fake.server,
          pending: null,
          transcript: [{ at: 1, speaker: "you", text: "hi" }],
        };
      if (route.includes("/local/speech")) return { items: [] };
      if (route.includes("/local/hear")) return { text: "run it", echo: false, turn: true };
      if (route.includes("/local/cue")) return { mp3: "cue-mp3" };
      if (route === "/api/personal/voice/reconnect") {
        if (fake.refuseReconnect) throw { body: { error: "Codex voice sent no answer" } };
        return { sdp: "answer-2" };
      }
      if (route === "/api/personal/voice/hangup" && fake.onHangup !== null) {
        return fake.onHangup();
      }
      return { ok: true };
    },
    microphone: async () => {
      if (options.deny === true) throw new Error("denied");
      fake.microphones++;
      return "mic";
    },
    releaseMicrophone: (mic) => fake.released.push(mic),
    setMicrophoneEnabled: (_mic, enabled) => fake.enabled.push(enabled),
    isMicrophoneDenied: (error) => error instanceof Error && error.message === "denied",
    openPeer: (_mic, handlers) => {
      fake.events = handlers.onEvent;
      fake.failed = handlers.onFailed;
      const index = fake.peers++;
      fake.stopped.push(false);
      return {
        offer: async () => (index === 0 ? "offer" : `offer-${index + 1}`),
        accept: async () => undefined,
        ...(options.holdLink === true
          ? { connected: () => new Promise<void>((resolve) => (fake.linkUp = resolve)) }
          : {}),
        send: (event) => {
          if (!fake.peerChannelOpen) return false;
          fake.peerSent.push(event);
          return true;
        },
        stop: () => void (fake.stopped[index] = true),
      };
    },
    watchSpeech: async (_mic, onChange) => {
      fake.speech = onChange;
      fake.watching = true;
      return () => void (fake.watching = false);
    },
    openLocal: async (_mic, routes, handlers) => {
      fake.local.routes = routes;
      fake.silences.push(handlers.endSilenceMs);
      fake.cues = handlers.cues ?? null;
      fake.playbackProblem = handlers.onPlaybackProblem ?? null;
      return {
        stop: () => undefined,
        setEndSilenceMs: (ms) => void fake.silences.push(ms),
        quietCues: () => void fake.quieted++,
        endTurn: async () => void fake.order.push("flush"),
      };
    },
  };
  return { fake, platform };
}

function setup(
  engine: "codex" | "local" = "codex",
  options: {
    deny?: boolean;
    refuse?: string;
    holdLink?: boolean;
    noLab?: boolean;
    pause?: () => number;
    cues?: () => boolean;
    micMode?: () => "open" | "push-to-talk";
    warn?: (message: string, error: unknown) => void;
  } = {},
) {
  const store = memoryStore();
  const { fake, platform } = fakePlatform(options);
  const lifecycle: Array<string> = [];
  const switched: Array<CallThreadRef> = [];
  const controller = createVoiceCallController({
    store,
    platform: () => platform,
    engine: () => engine,
    ...(options.pause === undefined ? {} : { endOfTurnMs: options.pause }),
    ...(options.cues === undefined ? {} : { turnCues: options.cues }),
    ...(options.micMode === undefined ? {} : { micMode: options.micMode }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
    now: () => 50_000,
    onLive: (callId) => lifecycle.push(`live:${callId}`),
    onEnd: (reason) => lifecycle.push(`end:${reason}`),
    onThreadSwitched: (nextRef) => switched.push(nextRef),
  });
  return { store, fake, controller, lifecycle, switched };
}

describe("call bar words", () => {
  it("says who has the floor", () => {
    const base = { ...idleVoiceCall, phase: "live" as const };
    expect(callStatus({ ...base, phase: "connecting" }, 0)).toBe("connecting");
    expect(callStatus({ ...base, voiceAt: 9_500 }, 10_000)).toBe("speaking");
    expect(callStatus({ ...base, pending: "approval" }, 10_000)).toBe("your-turn");
    expect(callStatus({ ...base, muted: true }, 10_000)).toBe("muted");
    expect(callStatus({ ...base, working: true }, 10_000)).toBe("working");
    expect(callStatus(base, 10_000)).toBe("listening");
    expect(formatCallTime(65_400)).toBe("1:05");
  });

  it("classifies both voice layers' data-channel events", () => {
    expect(classifyVoiceEvent({ type: "turn.delta" })).toBe("voice");
    expect(classifyVoiceEvent({ type: "session.input_transcript.delta" })).toBe("heard");
    expect(classifyVoiceEvent({ type: "session.closed" })).toBe("closed");
    expect(classifyVoiceEvent({ type: "other" })).toBeNull();
  });

  it("round-trips PCM through base64", () => {
    const pcm = Float32Array.from([0, 0.5, -0.25, 1]);
    expect(Array.from(base64ToPcm(pcmToBase64(pcm)))).toEqual(Array.from(pcm));
  });
});

describe("the call controller", () => {
  it("starts a Codex call with the offer and goes live on the answer", async () => {
    const { store, fake, controller, lifecycle } = setup();
    await controller.startCall(thread);
    expect(fake.calls[0]).toEqual({
      route: "/api/personal/voice/call",
      body: {
        threadId: "thread-1",
        sdp: "offer",
        engine: "codex",
        reportsReady: true,
        dynamicTurn: true,
      },
    });
    expect(store.getState()).toMatchObject({ phase: "live", callId: "call-1", threadRef: thread });
    expect(lifecycle).toEqual(["live:call-1"]);
    fake.events?.({ type: "turn.delta" });
    expect(callStatus(store.getState(), 50_500)).toBe("speaking");
  });

  it("reports the audio link up once it connects, so the first words are heard", async () => {
    const { fake, controller } = setup("codex", { holdLink: true });
    await controller.startCall(thread, { ringId: "ring-1" });
    const ready = () => fake.calls.filter((call) => call.route === "/api/personal/voice/ready");
    // Live on the answer, but the link isn't up: the server still holds the opening.
    expect(ready()).toEqual([]);
    fake.linkUp?.();
    await vi.waitFor(() =>
      expect(ready()).toEqual([{ route: "/api/personal/voice/ready", body: { callId: "call-1" } }]),
    );
  });

  it("reports the link up after a while even if it never says it connected", async () => {
    vi.useFakeTimers();
    try {
      const { fake, controller } = setup("codex", { holdLink: true });
      await controller.startCall(thread);
      const ready = () => fake.calls.filter((call) => call.route === "/api/personal/voice/ready");
      await vi.advanceTimersByTimeAsync(LINK_UP_WAIT_MS - 1);
      expect(ready()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ready()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hung-up call never reports its link up", async () => {
    const { fake, controller } = setup("codex", { holdLink: true });
    await controller.startCall(thread);
    await controller.hangUp();
    fake.linkUp?.();
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(fake.calls.some((call) => call.route === "/api/personal/voice/ready")).toBe(false);
  });

  it("hangs up optimistically: goes idle immediately, then posts hang-up and releases mic", async () => {
    const { store, fake, controller, lifecycle } = setup();
    await controller.startCall(thread);
    let resolveHangup!: (value: unknown) => void;
    fake.onHangup = () =>
      new Promise((resolve) => {
        resolveHangup = resolve;
      });
    const hanging = controller.hangUp();
    // Immediately idle before the server responds, with mic muted so nothing leaks in flight.
    assert.strictEqual(store.getState().phase, "idle");
    assert.strictEqual(store.getState().callId, null);
    assert.strictEqual(fake.enabled.at(-1), false);
    assert.deepStrictEqual(fake.released, []);
    assert.deepStrictEqual(lifecycle, ["live:call-1"]);

    resolveHangup({ ended: true });
    await hanging;
    assert.deepStrictEqual(fake.calls.at(-1), {
      route: "/api/personal/voice/hangup",
      body: { callId: "call-1" },
    });
    assert.deepStrictEqual(fake.released, ["mic"]);
    assert.strictEqual(store.getState().phase, "idle");
    assert.deepStrictEqual(lifecycle, ["live:call-1", "end:hung-up"]);
  });

  it("rolls back an optimistic hang-up with a notice when the server refuses", async () => {
    const { store, fake, controller, lifecycle } = setup();
    await controller.startCall(thread);
    fake.onHangup = () => Promise.reject({ body: { error: "Server busy; call still live." } });
    await controller.hangUp();
    assert.strictEqual(store.getState().phase, "live");
    assert.strictEqual(store.getState().callId, "call-1");
    assert.strictEqual(store.getState().hangupError, "Server busy; call still live.");
    // Microphone was re-enabled on rollback and never released; onEnd never fired.
    assert.strictEqual(fake.enabled.at(-1), true);
    assert.deepStrictEqual(fake.released, []);
    assert.deepStrictEqual(lifecycle, ["live:call-1"]);

    controller.dismissHangupError();
    assert.strictEqual(store.getState().hangupError, null);
  });

  it("waits for an in-flight hang-up before starting a call on another thread", async () => {
    const { store, fake, controller } = setup();
    await controller.startCall(thread);
    let resolveHangup!: (value: unknown) => void;
    fake.onHangup = () =>
      new Promise((resolve) => {
        resolveHangup = resolve;
      });
    const hanging = controller.hangUp();
    assert.strictEqual(store.getState().phase, "idle");
    const otherThread: CallThreadRef = { environmentId: "env", threadId: "thread-2" };
    const starting = controller.startCall(otherThread);
    // Start hasn't posted yet while hang-up is still reconciling.
    assert.strictEqual(fake.calls.filter((c) => c.route === "/api/personal/voice/call").length, 1);
    resolveHangup({ ended: true });
    await Promise.all([hanging, starting]);
    assert.strictEqual(store.getState().phase, "live");
    assert.deepStrictEqual(store.getState().threadRef, otherThread);
  });

  it("ends when the server says the call is over (the idle timeout)", async () => {
    const { store, fake, controller, lifecycle } = setup();
    await controller.startCall(thread);
    await controller.refreshCall();
    expect(store.getState().transcript).toHaveLength(1);
    fake.server = { live: false, endReason: "idle", working: false };
    await controller.refreshCall();
    expect(store.getState()).toMatchObject({ phase: "ended", endReason: "idle" });
    expect(fake.released).toEqual(["mic"]);
    expect(lifecycle.at(-1)).toBe("end:idle");
  });

  it("ends when the peer link fails and the server no longer holds the call", async () => {
    const { store, fake, controller } = setup();
    await controller.startCall(thread);
    fake.server = { live: false, endReason: null, working: false };
    fake.failed?.();
    await vi.waitFor(() =>
      expect(store.getState()).toMatchObject({ phase: "ended", endReason: "connection-lost" }),
    );
  });

  describe("a cut-off call", () => {
    it("is a remote engine's call that ended without William or the idle timeout", () => {
      const ended = {
        ...idleVoiceCall,
        phase: "ended" as const,
        callEngine: "codex" as const,
        endReason: "engine-closed",
      };
      expect(cutOffEngine(ended)).toBe("codex");
      expect(cutOffEngine({ ...ended, endReason: "hung-up" })).toBeNull();
      expect(cutOffEngine({ ...ended, endReason: "idle" })).toBeNull();
      expect(cutOffEngine({ ...ended, callEngine: "local" })).toBeNull();
      expect(cutOffEngine({ ...ended, error: { kind: "start" } })).toBeNull();
      expect(cutOffEngine({ ...ended, phase: "live" })).toBeNull();
    });

    it("takes the server's reason when the link closes, so its idle hangup isn't a cut-off", async () => {
      const { store, fake, controller } = setup();
      await controller.startCall(thread);
      fake.server = { live: false, endReason: "idle", working: false };
      fake.events?.({ type: "session.closed", reason: "server" });
      await vi.waitFor(() => expect(store.getState().phase).toBe("ended"));
      expect(store.getState().endReason).toBe("idle");
      expect(cutOffEngine(store.getState())).toBeNull();
    });

    it("continues the same thread on the local engine, telling the server what was cut off", async () => {
      const { store, fake, controller, lifecycle } = setup("codex");
      await controller.startCall(thread);
      expect(store.getState().callEngine).toBe("codex");
      fake.server = { live: false, endReason: null, working: false };
      fake.events?.({ type: "session.closed", reason: "rate_limited" });
      await vi.waitFor(() => expect(cutOffEngine(store.getState())).toBe("codex"));
      fake.server = { live: true, endReason: null, working: false };
      await controller.continueOnLocal();
      const start = fake.calls.filter(
        (call) => call.route === "/api/personal/voice/call" && call.body !== undefined,
      );
      expect(start.at(-1)?.body).toEqual({
        threadId: "thread-1",
        sdp: "",
        engine: "local",
        dynamicTurn: true,
        continuesFrom: "codex",
        continuesCallId: "call-1",
      });
      expect(store.getState()).toMatchObject({
        phase: "live",
        callEngine: "local",
        threadRef: thread,
      });
      expect(lifecycle).toEqual(["live:call-1", "end:rate_limited", "live:call-1"]);
    });

    it("offers nothing after a normal end", async () => {
      const { store, fake, controller } = setup("codex");
      await controller.startCall(thread);
      await controller.hangUp();
      const before = fake.calls.length;
      await controller.continueOnLocal();
      expect(fake.calls).toHaveLength(before);
      expect(store.getState().phase).toBe("idle");
    });
  });

  describe("a dropped voice connection", () => {
    const reconnects = (fake: Fake) =>
      fake.calls.filter((call) => call.route === "/api/personal/voice/reconnect");

    it("reconnects once, on the same microphone, while the server holds the call", async () => {
      const { store, fake, controller, lifecycle } = setup();
      await controller.startCall(thread);
      fake.failed?.();
      await vi.waitFor(() => expect(reconnects(fake)).toHaveLength(1));
      expect(reconnects(fake)[0]?.body).toEqual({ callId: "call-1", sdp: "offer-2" });
      await vi.waitFor(() => expect(store.getState().link).toBe("up"));
      expect(store.getState()).toMatchObject({ phase: "live", callId: "call-1" });
      // No new permission prompt and no new call: the same mic, the old peer closed.
      expect(fake.microphones).toBe(1);
      expect(fake.stopped).toEqual([true, false]);
      expect(lifecycle).toEqual(["live:call-1"]);
    });

    it("reconnects when the server saw the drop first", async () => {
      const { fake, controller } = setup();
      await controller.startCall(thread);
      fake.server = { ...fake.server, dropped: "transport_closed" };
      await controller.refreshCall();
      expect(reconnects(fake)).toHaveLength(1);
    });

    it("after a failed reconnect, keeps the call and offers Reconnect or local voice", async () => {
      const { store, fake, controller } = setup();
      await controller.startCall(thread);
      fake.refuseReconnect = true;
      fake.server = { ...fake.server, dropped: "transport_closed" };
      await controller.refreshCall();
      expect(store.getState()).toMatchObject({ phase: "live", link: "dropped" });
      expect(droppedEngine(store.getState())).toBe("codex");
      // Only one automatic try per drop.
      await controller.refreshCall();
      expect(reconnects(fake)).toHaveLength(1);
      // His tap tries again.
      fake.refuseReconnect = false;
      await controller.reconnect();
      expect(store.getState().link).toBe("up");
      expect(reconnects(fake)).toHaveLength(2);
    });

    it("switches a dropped call to local voice, carrying its held words", async () => {
      const { store, fake, controller } = setup();
      await controller.startCall(thread);
      fake.refuseReconnect = true;
      fake.server = { ...fake.server, dropped: "transport_closed" };
      await controller.refreshCall();
      await controller.continueOnLocal();
      expect(fake.calls.some((call) => call.route === "/api/personal/voice/hangup")).toBe(true);
      const start = fake.calls.filter(
        (call) => call.route === "/api/personal/voice/call" && call.body !== undefined,
      );
      expect(start.at(-1)?.body).toMatchObject({
        engine: "local",
        continuesFrom: "codex",
        continuesCallId: "call-1",
      });
      expect(store.getState()).toMatchObject({ phase: "live", callEngine: "local", link: "up" });
    });
  });

  it("carries the server's word that the local voice can't speak, and clears it", async () => {
    const { store, fake, controller } = setup("local");
    await controller.startCall(thread);
    const install = "Install Kokoro under Settings › Voice › Read aloud.";
    fake.server = { ...fake.server, voiceProblem: install };
    await controller.refreshCall();
    expect(store.getState().voiceProblem).toBe(install);
    fake.server = { ...fake.server, voiceProblem: null };
    await controller.refreshCall();
    expect(store.getState().voiceProblem).toBeNull();
  });

  describe("following across threads", () => {
    it("moves the live call via /switch without reconnecting and toggles followLocked", async () => {
      const { store, fake, controller } = setup("codex");
      await controller.startCall(thread);
      const other = { environmentId: thread.environmentId, threadId: "thread-2" };
      const ok = await controller.switchThread(other);
      expect(ok).toBe(true);
      expect(store.getState().threadRef).toEqual(other);
      expect(fake.peers).toBe(1);
      expect(
        fake.calls.some(
          (call) =>
            call.route === "/api/personal/voice/switch" &&
            JSON.stringify(call.body) ===
              JSON.stringify({ callId: "call-1", threadId: "thread-2" }),
        ),
      ).toBe(true);
      controller.setFollowLocked(true);
      expect(store.getState().followLocked).toBe(true);
      controller.setFollowLocked(false);
      expect(store.getState().followLocked).toBe(false);
    });

    it("syncs server-initiated thread switches during refreshCall and notifies onThreadSwitched", async () => {
      const { store, fake, controller, switched } = setup("local");
      await controller.startCall(thread);
      fake.server = { ...fake.server, threadId: "thread-david" };
      await controller.refreshCall();
      expect(store.getState().threadRef).toEqual({
        environmentId: thread.environmentId,
        threadId: "thread-david",
      });
      expect(switched).toEqual([{ environmentId: thread.environmentId, threadId: "thread-david" }]);
    });
  });

  it("says on the call bar when the client can't play the voice, and clears it once it can", async () => {
    const { store, fake, controller } = setup("local");
    await controller.startCall(thread);
    const refused = "Couldn't play the reply: NotSupportedError: no supported source";
    fake.playbackProblem?.(refused);
    expect(store.getState().voiceProblem).toBe(refused);
    // The server's view refreshes without wiping it.
    await controller.refreshCall();
    expect(store.getState().voiceProblem).toBe(refused);
    fake.playbackProblem?.(null);
    expect(store.getState().voiceProblem).toBeNull();
    await controller.refreshCall();
    expect(store.getState().voiceProblem).toBeNull();
  });

  it("tells the server when the mic hears William, and stops when muted or hung up", async () => {
    const { fake, controller } = setup();
    await controller.startCall(thread);
    const mic = () =>
      fake.calls.filter((call) => call.route === "/api/personal/voice/mic").map((c) => c.body);
    fake.speech?.(true);
    fake.speech?.(true);
    fake.speech?.(false);
    expect(mic()).toEqual([
      { callId: "call-1", speaking: true },
      { callId: "call-1", speaking: true },
      { callId: "call-1", speaking: false },
    ]);
    fake.speech?.(true);
    controller.toggleMute();
    // Muted, speech counts as quiet, said once.
    fake.speech?.(true);
    fake.speech?.(true);
    expect(mic().slice(3)).toEqual([
      { callId: "call-1", speaking: true },
      { callId: "call-1", speaking: false },
    ]);
    await controller.hangUp();
    expect(fake.watching).toBe(false);
  });

  it("words a refused microphone and a server refusal", async () => {
    const denied = setup("codex", { deny: true });
    await denied.controller.startCall(thread);
    expect(denied.store.getState().error).toEqual({ kind: "microphone" });
    expect(denied.lifecycle).toEqual(["end:failed"]);
    const refused = setup("codex", { refuse: "Sign in to Codex first." });
    await refused.controller.startCall(thread);
    expect(refused.store.getState().error).toEqual({
      kind: "server",
      message: "Sign in to Codex first.",
    });
    expect(refused.fake.released).toEqual(["mic"]);
  });

  it("mutes the microphone and keeps muted speech off the local engine", async () => {
    const { fake, controller } = setup("local");
    await controller.startCall(thread);
    expect(fake.calls[0]?.body).toEqual({
      threadId: "thread-1",
      sdp: "",
      engine: "local",
      dynamicTurn: true,
    });
    controller.toggleMute();
    expect(fake.enabled).toEqual([false]);
    await fake.local.routes?.hear(new Float32Array(4), false);
    expect(fake.calls.some((call) => call.route.includes("/local/hear"))).toBe(false);
    controller.setMuted(false);
    await fake.local.routes?.hear(new Float32Array(4), false);
    expect(fake.calls.at(-1)?.route).toBe("/api/personal/voice/local/hear?callId=call-1");
  });
});

describe("turn cues on a local call", () => {
  it("follow the setting and mute, report accepted turns and fetch clips by kind", async () => {
    let setting = true;
    const { fake, controller, store } = setup("local", { cues: () => setting });
    await controller.startCall(thread);
    expect(fake.cues?.enabled()).toBe(true);
    // "Waiting" only while the agent works.
    expect(fake.cues?.replyPending()).toBe(false);
    store.setState({ working: true });
    expect(fake.cues?.replyPending()).toBe(true);
    // The server's answer says whether a turn went on; cue echoes ride along.
    expect(await fake.local.routes?.hear(new Float32Array(4), false, ["Got it."])).toEqual({
      turn: true,
    });
    expect(fake.calls.at(-1)?.body).toMatchObject({ alsoSaid: ["Got it."] });
    expect(await fake.local.routes?.cue?.("waiting", 2)).toBe("cue-mp3");
    expect(fake.calls.at(-1)?.route).toBe(
      "/api/personal/voice/local/cue?callId=call-1&kind=waiting&index=2",
    );
    // Mute stops a cue at once, and none plays while muted.
    controller.setMuted(true);
    expect(fake.quieted).toBe(1);
    expect(fake.cues?.enabled()).toBe(false);
    expect(await fake.local.routes?.hear(new Float32Array(4), false)).toEqual({ turn: false });
    controller.setMuted(false);
    // One switch turns them off, mid-call too.
    setting = false;
    expect(fake.cues?.enabled()).toBe(false);
  });

  it("are not offered to the loop when the client has no setting", async () => {
    const { fake, controller } = setup("local");
    await controller.startCall(thread);
    expect(fake.cues).toBeNull();
  });
});

describe("the pause before sending", () => {
  it("runs 0.5 to 3 s in quarter-second steps, held at the ends", () => {
    expect(PAUSE_CHOICES_MS[0]).toBe(500);
    expect(PAUSE_CHOICES_MS.at(-1)).toBe(3_000);
    expect(PAUSE_CHOICES_MS).toHaveLength(11);
    expect(stepPause(1_500, 1)).toBe(1_750);
    expect(stepPause(500, -1)).toBe(500);
    expect(stepPause(3_000, 1)).toBe(3_000);
    expect(clampPause(1_380)).toBe(1_500);
    expect(clampPause(10_000)).toBe(3_000);
    expect(clampPause("x")).toBe(1_500);
    expect(formatPause(750)).toBe("0.75 s");
    expect(formatPause(2_000)).toBe("2 s");
  });

  it("changes a live Codex call's pause on the server, from the next turn", async () => {
    let pause = 1_500;
    const { fake, controller } = setup("codex", { pause: () => pause });
    await controller.startCall(thread);
    expect(fake.calls[0]?.body).toMatchObject({ endOfTurnMs: 1_500 });
    pause = 2_250;
    await controller.setPause(pause);
    expect(fake.calls.at(-1)).toEqual({
      route: "/api/personal/voice/pause",
      body: { callId: "call-1", endOfTurnMs: 2_250 },
    });
  });

  it("changes a live local call's detector at once, and tells the server", async () => {
    const { fake, controller } = setup("local", { pause: () => 1_000 });
    await controller.startCall(thread);
    await controller.setPause(2_750);
    expect(fake.silences).toEqual([1_000, 2_750]);
    expect(fake.calls.at(-1)?.body).toEqual({ callId: "call-1", endOfTurnMs: 2_750 });
  });

  it("does nothing without a live call", async () => {
    const { fake, controller } = setup("codex");
    await controller.setPause(1_000);
    expect(fake.calls).toEqual([]);
  });
});

describe("label my turns", () => {
  it("turns on for the live call and survives a refresh while the change is on its way", async () => {
    const { fake, store, controller } = setup("codex");
    await controller.startCall(thread);
    await controller.setLabelTurns(true);
    expect(store.getState().labelTurns).toBe(true);
    expect(fake.calls.at(-1)).toEqual({
      route: "/api/personal/voice/label-turns",
      body: { callId: "call-1", on: true },
    });
    // The server's copy wins once nothing is on its way.
    fake.server = { ...fake.server, labelTurns: false };
    await controller.refreshCall();
    expect(store.getState().labelTurns).toBe(false);
  });

  it("a local tap flushes what it still hears before the turn ends, and posts the tap to the lab", async () => {
    const { fake, controller } = setup("local");
    await controller.startCall(thread);
    fake.order.length = 0;
    await controller.endTurn("space");
    expect(fake.order.filter((route) => !route.includes("/local/"))).toEqual([
      "/api/personal/voice/lab/tap",
      "flush",
      "/api/personal/voice/end-turn",
    ]);
    expect(fake.calls.find((call) => call.route === "/api/personal/voice/lab/tap")?.body).toEqual({
      callId: "call-1",
      at: 50_000,
      source: "space",
    });
    expect(fake.calls.at(-1)?.body).toEqual({ callId: "call-1" });
  });

  it("a server without the voice lab doesn't break the call: the turn still ends", async () => {
    const warn = vi.fn();
    const { fake, store, controller } = setup("codex", { noLab: true, warn });
    await controller.startCall(thread);
    await controller.endTurn();
    await controller.endTurn();
    expect(fake.calls.filter((call) => call.route === "/api/personal/voice/end-turn")).toHaveLength(
      2,
    );
    expect(store.getState().phase).toBe("live");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a live call", async () => {
    const { fake, controller } = setup("codex");
    await controller.endTurn();
    await controller.setLabelTurns(true);
    expect(fake.calls).toEqual([]);
  });
});

describe("the local voice loop", () => {
  const loud = () => Float32Array.from({ length: 1_600 }, (_, index) => 0.3 * Math.sin(index / 3));

  /** A quiet room, then William at a normal level: loud enough alone, not over the echo bar. */
  const quiet = () => Float32Array.from({ length: 1_600 }, (_, index) => 0.001 * Math.sin(index));
  const normal = () => Float32Array.from({ length: 1_600 }, (_, i) => 0.02 * Math.sin(i / 3));
  const speakNormally = (loop: { push: (chunk: Float32Array) => void }) => {
    for (let index = 0; index < 10; index++) loop.push(quiet());
    for (let index = 0; index < 10; index++) loop.push(normal());
    for (let index = 0; index < 16; index++) loop.push(quiet());
  };

  it("a tap ends the utterance in progress at once and waits until the server has heard it", async () => {
    vi.useFakeTimers();
    const posts: Array<string> = [];
    let finish: (() => void) | null = null;
    const loop = createLocalVoiceLoop({
      routes: {
        hear: (_pcm, continues) => {
          posts.push(continues ? "piece" : "end");
          return new Promise<void>((resolve) => (finish = resolve));
        },
        speech: async () => [],
        audio: async () => null,
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
    });
    for (let index = 0; index < 10; index++) loop.push(quiet());
    // Mid-sentence: still talking when he taps.
    for (let index = 0; index < 6; index++) loop.push(normal());
    let done = false;
    const ended = loop.endTurn().then(() => void (done = true));
    expect(posts).toEqual(["end"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    finish!();
    await ended;
    expect(done).toBe(true);
    loop.stop();
    vi.useRealTimers();
  });

  it("still hears William when the voice's audio fails (no local voice installed)", async () => {
    vi.useFakeTimers();
    const heard: Array<number> = [];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (pcm) => void heard.push(pcm.length),
        speech: async (after) => (after < 1 ? [{ id: 1, text: "Sent to the agent." }] : []),
        audio: async () => {
          throw new Error("502 Install Kokoro under Settings › Voice › Read aloud.");
        },
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(10);
    speakNormally(loop);
    expect(heard).toHaveLength(1);
    loop.stop();
    vi.useRealTimers();
  });

  it("sends a turn longer than 30 s in pieces, one at a time and in order", async () => {
    vi.useFakeTimers();
    const sent: Array<string> = [];
    let finishFirst: (() => void) | null = null;
    const loop = createLocalVoiceLoop({
      routes: {
        hear: (_pcm, continues) => {
          sent.push(continues ? "piece" : "end");
          if (sent.length > 1) return Promise.resolve();
          // Parakeet is still on the first piece when the turn ends.
          return new Promise<void>((resolve) => {
            finishFirst = resolve;
          });
        },
        speech: async () => [],
        audio: async () => null,
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
    });
    for (let index = 0; index < 10; index++) loop.push(quiet());
    // 33 s of talk, a breath every second.
    for (let second = 0; second < 33; second++) {
      for (let index = 0; index < 9; index++) loop.push(normal());
      loop.push(quiet());
    }
    for (let index = 0; index < 16; index++) loop.push(quiet());
    expect(sent).toEqual(["piece"]);
    finishFirst!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["piece", "end"]);
    loop.stop();
    vi.useRealTimers();
  });

  it("with dynamic end of turn, sends a finished sentence well before the whole pause", async () => {
    vi.useFakeTimers();
    const posts: Array<string> = [];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (pcm, continues) => {
          posts.push(continues ? `piece ${pcm.length}` : `end ${pcm.length}`);
          return continues ? { turn: false, soFar: "Run the tests." } : { turn: true };
        },
        speech: async () => [],
        audio: async () => null,
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      endSilenceMs: 1_500,
      dynamicTurn: true,
    });
    for (let index = 0; index < 10; index++) loop.push(quiet());
    for (let index = 0; index < 10; index++) loop.push(normal());
    for (let index = 0; index < 3; index++) loop.push(quiet());
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/^piece /);
    // Two more quiet chunks: half a second after he stopped, the turn ends.
    for (let index = 0; index < 2; index++) loop.push(quiet());
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toEqual([posts[0], "end 0"]);
    loop.stop();
    vi.useRealTimers();
  });

  it("with dynamic end of turn, waits 3 s after trailing words, past the 1.5 s pause", async () => {
    vi.useFakeTimers();
    const posts: Array<string> = [];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (_pcm, continues) => {
          posts.push(continues ? "piece" : "end");
          return continues ? { turn: false, soFar: "I want you to, um" } : { turn: true };
        },
        speech: async () => [],
        audio: async () => null,
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      endSilenceMs: 1_500,
      dynamicTurn: true,
    });
    for (let index = 0; index < 10; index++) loop.push(quiet());
    for (let index = 0; index < 10; index++) loop.push(normal());
    for (let index = 0; index < 29; index++) {
      loop.push(quiet());
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(posts).toEqual(["piece"]);
    loop.push(quiet());
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toEqual(["piece", "end"]);
    loop.stop();
    vi.useRealTimers();
  });

  it("stops raising the echo bar when a playback never ends", async () => {
    vi.useFakeTimers();
    const heard: Array<number> = [];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (pcm) => void heard.push(pcm.length),
        speech: async (after) => (after < 1 ? [{ id: 1, text: "Sent to the agent." }] : []),
        audio: async () => "mp3",
      },
      // The audio element never reports an end or an error.
      player: { play: () => new Promise<void>(() => undefined), stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(10);
    // While it "plays", his normal voice is under the echo bar.
    speakNormally(loop);
    expect(heard).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(PLAYBACK_GUARD_MS);
    speakNormally(loop);
    expect(heard).toHaveLength(1);
    loop.stop();
    vi.useRealTimers();
  });

  it("plays new speech in order and stops it when William talks over it", async () => {
    vi.useFakeTimers();
    const played: Array<string> = [];
    let stops = 0;
    let finishPlay: (() => void) | null = null;
    let items = [
      { id: 1, text: "Sent." },
      { id: 2, text: "The answer is Paris." },
    ];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async () => undefined,
        speech: async (after) => {
          const fresh = items.filter((item) => item.id > after);
          items = [];
          return fresh;
        },
        audio: async (id) => `mp3-${id}`,
      },
      player: {
        play: (mp3) =>
          new Promise<void>((resolve) => {
            played.push(mp3);
            finishPlay = resolve;
          }),
        stop: () => {
          stops++;
          finishPlay?.();
        },
      },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(played).toEqual(["mp3-1"]);
    // William starts talking: the voice stops and the queued item is dropped.
    loop.push(loud());
    loop.push(loud());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stops).toBe(1);
    expect(played).toEqual(["mp3-1"]);
    loop.stop();
    vi.useRealTimers();
  });
});

describe("mute flushes and sends the current turn (W128)", () => {
  const quiet = () => new Float32Array(1600);
  const normal = () => new Float32Array(1600).fill(0.05);

  it("local voice: muting mid-utterance flushes buffered speech, ignores post-mute audio, and delivers cleanly", async () => {
    vi.useFakeTimers();
    const store = memoryStore();
    let clock = 50_000;
    const enabled: Array<boolean> = [];
    const hearPosts: Array<{ continues: boolean; samples: number }> = [];
    let releaseFirstHear: (() => void) | null = null;
    const holder: { loop: ReturnType<typeof createLocalVoiceLoop> | null } = { loop: null };

    const platform: CallPlatform<string> = {
      request: async (_env, route, init) => {
        if (route === "/api/personal/voice/call" && init?.method === "POST")
          return { callId: "call-1", sdp: "" };
        if (route.includes("/local/speech")) return { items: [] };
        if (route.includes("/local/hear")) {
          const body = JSON.parse(init?.body ?? "{}") as { pcm: string; continues: boolean };
          hearPosts.push({ continues: body.continues, samples: base64ToPcm(body.pcm).length });
          if (hearPosts.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstHear = resolve;
            });
            return { turn: false, soFar: "Wait before you" };
          }
          return { turn: true };
        }
        return { ok: true };
      },
      microphone: async () => "mic",
      releaseMicrophone: () => undefined,
      setMicrophoneEnabled: (_mic, on) => void enabled.push(on),
      isMicrophoneDenied: () => false,
      openPeer: () => {
        throw new Error("not used");
      },
      openLocal: async (_mic, routes, handlers) => {
        const created = createLocalVoiceLoop({
          routes,
          player: { play: async () => undefined, stop: () => undefined },
          ...handlers,
          dynamicTurn: true,
          pollMs: 60_000,
        });
        holder.loop = created;
        return {
          stop: created.stop,
          setEndSilenceMs: created.setEndSilenceMs,
          quietCues: created.quietCues,
          setMuted: created.setMuted,
          endTurn: created.endTurn,
          skip: created.skip,
        };
      },
    };

    const controller = createVoiceCallController({
      store,
      platform: () => platform,
      engine: () => "local",
      now: () => clock,
    });
    await controller.startCall(thread);
    const activeLoop = holder.loop;
    assert.isNotNull(activeLoop);

    // Seed noise floor, speak, trigger a dynamic pause (starts first in-flight hear),
    // then keep speaking mid-utterance before muting.
    for (let i = 0; i < 10; i++) activeLoop.push(quiet());
    for (let i = 0; i < 6; i++) activeLoop.push(normal());
    for (let i = 0; i < 3; i++) activeLoop.push(quiet());
    expect(hearPosts).toHaveLength(1);
    expect(hearPosts[0]?.continues).toBe(true);

    // William resumes speaking, then hits Mute mid-sentence.
    for (let i = 0; i < 4; i++) activeLoop.push(normal());
    controller.toggleMute();

    expect(store.getState().muted).toBe(true);
    expect(enabled).toEqual([false]);

    // Audio pushed after Mute (e.g. kids walking in) is completely ignored.
    for (let i = 0; i < 10; i++) activeLoop.push(normal());
    for (let i = 0; i < 20; i++) activeLoop.push(quiet());

    // First in-flight piece resolves; the flushed final turn must still upload even though muted=true.
    releaseFirstHear!();
    await vi.advanceTimersByTimeAsync(0);
    expect(hearPosts).toHaveLength(2);
    expect(hearPosts[1]?.continues).toBe(false);
    expect(hearPosts[1]?.samples).toBeGreaterThan(0);

    // Unmuting allows a new turn normally.
    clock += 5_000;
    controller.setMuted(false);
    expect(store.getState().muted).toBe(false);
    for (let i = 0; i < 6; i++) activeLoop.push(normal());
    for (let i = 0; i < 16; i++) activeLoop.push(quiet());
    await vi.advanceTimersByTimeAsync(0);
    expect(hearPosts.length).toBeGreaterThanOrEqual(3);
    expect(hearPosts.at(-1)?.continues).toBe(false);

    await controller.hangUp();
    vi.useRealTimers();
  });

  it("local voice: muting while silent sends nothing and ignores audio until unmuted", async () => {
    vi.useFakeTimers();
    const store = memoryStore();
    const hearCalls: Array<unknown> = [];
    const holder: { loop: ReturnType<typeof createLocalVoiceLoop> | null } = { loop: null };

    const platform: CallPlatform<string> = {
      request: async (_env, route, init) => {
        if (route === "/api/personal/voice/call" && init?.method === "POST")
          return { callId: "call-1", sdp: "" };
        if (route.includes("/local/speech")) return { items: [] };
        if (route.includes("/local/hear")) {
          hearCalls.push(JSON.parse(init?.body ?? "{}"));
          return { turn: true };
        }
        return { ok: true };
      },
      microphone: async () => "mic",
      releaseMicrophone: () => undefined,
      setMicrophoneEnabled: () => undefined,
      isMicrophoneDenied: () => false,
      openPeer: () => {
        throw new Error("not used");
      },
      openLocal: async (_mic, routes, handlers) => {
        const created = createLocalVoiceLoop({
          routes,
          player: { play: async () => undefined, stop: () => undefined },
          ...handlers,
          pollMs: 60_000,
        });
        holder.loop = created;
        return {
          stop: created.stop,
          setEndSilenceMs: created.setEndSilenceMs,
          quietCues: created.quietCues,
          setMuted: created.setMuted,
          endTurn: created.endTurn,
          skip: created.skip,
        };
      },
    };

    const controller = createVoiceCallController({
      store,
      platform: () => platform,
      engine: () => "local",
      now: () => 50_000,
    });
    await controller.startCall(thread);
    const activeLoop = holder.loop;
    assert.isNotNull(activeLoop);

    for (let i = 0; i < 10; i++) activeLoop.push(quiet());
    controller.setMuted(true);
    expect(store.getState().muted).toBe(true);

    // Speech while muted sends nothing.
    for (let i = 0; i < 8; i++) activeLoop.push(normal());
    for (let i = 0; i < 16; i++) activeLoop.push(quiet());
    await vi.advanceTimersByTimeAsync(0);
    expect(hearCalls).toEqual([]);

    await controller.hangUp();
    vi.useRealTimers();
  });

  it("codex / realtime: muting while speaking commits the buffer and mutes; muting while silent only mutes", async () => {
    const { fake, controller, store } = setup("codex");
    await controller.startCall(thread);

    // Muting while silent: only disables mic track, never sends input_audio_buffer.commit or end-turn.
    controller.setMuted(true);
    expect(store.getState().muted).toBe(true);
    expect(fake.enabled).toEqual([false]);
    expect(fake.peerSent).toEqual([]);
    expect(fake.calls.some((c) => c.route === "/api/personal/voice/end-turn")).toBe(false);

    // Unmute, start speaking (via watchSpeech), then mute mid-utterance.
    controller.setMuted(false);
    fake.speech?.(true);
    controller.setMuted(true);
    expect(fake.enabled).toEqual([false, true, false]);
    expect(fake.peerSent).toEqual([{ type: "input_audio_buffer.commit" }]);
    expect(
      fake.calls.filter((c) => c.route === "/api/personal/voice/end-turn").map((c) => c.body),
    ).toEqual([{ callId: "call-1" }]);

    // Unmute, speak via realtime speech_started event (e.g. phone without watchSpeech), then mute.
    controller.setMuted(false);
    fake.events?.({ type: "input_audio_buffer.speech_started" });
    controller.setMuted(true);
    expect(fake.peerSent).toEqual([
      { type: "input_audio_buffer.commit" },
      { type: "input_audio_buffer.commit" },
    ]);

    // Unmute, speech_started then speech_stopped (now silent), then mute: does NOT commit.
    controller.setMuted(false);
    fake.events?.({ type: "input_audio_buffer.speech_started" });
    fake.events?.({ type: "input_audio_buffer.speech_stopped" });
    controller.setMuted(true);
    expect(fake.peerSent).toHaveLength(2);

    await controller.hangUp();
  });
});

describe("push-to-talk and flushAndMute", () => {
  it("starts muted when micMode is push-to-talk and unmutes/re-mutes cleanly", async () => {
    const { store, fake, controller } = setup("codex", { micMode: () => "push-to-talk" });
    await controller.startCall(thread);
    assert.strictEqual(store.getState().phase, "live");
    assert.strictEqual(store.getState().muted, true);
    assert.deepStrictEqual(fake.enabled, [false]);

    // Hold to talk with no speech captured: flushAndMute re-mutes without sending an empty commit.
    controller.setMuted(false);
    assert.strictEqual(store.getState().muted, false);
    await controller.flushAndMute();
    assert.strictEqual(store.getState().muted, true);
    assert.deepStrictEqual(fake.peerSent, []);

    // Hold to talk with speech captured: flushAndMute sends input_audio_buffer.commit and re-mutes.
    controller.setMuted(false);
    fake.speech?.(true);
    await controller.flushAndMute();
    assert.strictEqual(store.getState().muted, true);
    assert.deepStrictEqual(fake.peerSent, [{ type: "input_audio_buffer.commit" }]);
  });

  it("flushes local utterance and sends end-turn while muting immediately", async () => {
    const { store, fake, controller } = setup("local", { micMode: () => "push-to-talk" });
    await controller.startCall(thread);
    assert.strictEqual(store.getState().muted, true);

    controller.setMuted(false);
    fake.order.length = 0;
    const flushing = controller.flushAndMute();
    // UI and mic cut immediately before the flush resolves.
    assert.strictEqual(store.getState().muted, true);
    assert.strictEqual(fake.enabled.at(-1), false);
    await flushing;
    assert.deepStrictEqual(fake.order, ["flush", "/api/personal/voice/end-turn"]);
  });
});
