import { describe, expect, it, vi } from "vite-plus/test";

import { createLocalVoiceLoop } from "./localVoiceLoop.ts";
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
  formatCallTime,
  formatPause,
  idleVoiceCall,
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
  server: { live: boolean; endReason: string | null; working: boolean };
  events: ((event: VoiceDataEvent) => void) | null;
  failed: (() => void) | null;
  readonly released: Array<string>;
  readonly enabled: Array<boolean>;
  readonly local: { routes: Parameters<CallPlatform<string>["openLocal"]>[1] | null };
  /** The local detector's pause: where it started and each change. */
  readonly silences: Array<number | undefined>;
}

function fakePlatform(options: { deny?: boolean; refuse?: string } = {}) {
  const fake: Fake = {
    calls: [],
    server: { live: true, endReason: null, working: false },
    events: null,
    failed: null,
    released: [],
    enabled: [],
    local: { routes: null },
    silences: [],
  };
  const platform: CallPlatform<string> = {
    request: async (_env, route, init) => {
      fake.calls.push({
        route,
        body: init?.body === undefined ? undefined : JSON.parse(init.body),
      });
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
      return { ok: true };
    },
    microphone: async () => {
      if (options.deny === true) throw new Error("denied");
      return "mic";
    },
    releaseMicrophone: (mic) => fake.released.push(mic),
    setMicrophoneEnabled: (_mic, enabled) => fake.enabled.push(enabled),
    isMicrophoneDenied: (error) => error instanceof Error && error.message === "denied",
    openPeer: (_mic, handlers) => {
      fake.events = handlers.onEvent;
      fake.failed = handlers.onFailed;
      return { offer: async () => "offer", accept: async () => undefined, stop: () => undefined };
    },
    openLocal: async (_mic, routes, handlers) => {
      fake.local.routes = routes;
      fake.silences.push(handlers.endSilenceMs);
      return { stop: () => undefined, setEndSilenceMs: (ms) => void fake.silences.push(ms) };
    },
  };
  return { fake, platform };
}

function setup(
  engine: "codex" | "local" = "codex",
  options: { deny?: boolean; refuse?: string; pause?: () => number } = {},
) {
  const store = memoryStore();
  const { fake, platform } = fakePlatform(options);
  const lifecycle: Array<string> = [];
  const controller = createVoiceCallController({
    store,
    platform: () => platform,
    engine: () => engine,
    ...(options.pause === undefined ? {} : { endOfTurnMs: options.pause }),
    now: () => 50_000,
    onLive: (callId) => lifecycle.push(`live:${callId}`),
    onEnd: (reason) => lifecycle.push(`end:${reason}`),
  });
  return { store, fake, controller, lifecycle };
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
      body: { threadId: "thread-1", sdp: "offer", engine: "codex" },
    });
    expect(store.getState()).toMatchObject({ phase: "live", callId: "call-1", threadRef: thread });
    expect(lifecycle).toEqual(["live:call-1"]);
    fake.events?.({ type: "turn.delta" });
    expect(callStatus(store.getState(), 50_500)).toBe("speaking");
  });

  it("hangs up: posts the hang-up, releases the mic, reports the end once", async () => {
    const { store, fake, controller, lifecycle } = setup();
    await controller.startCall(thread);
    await controller.hangUp();
    expect(fake.calls.at(-1)).toEqual({
      route: "/api/personal/voice/hangup",
      body: { callId: "call-1" },
    });
    expect(fake.released).toEqual(["mic"]);
    expect(store.getState()).toMatchObject({ phase: "ended", endReason: "hung-up" });
    expect(lifecycle).toEqual(["live:call-1", "end:hung-up"]);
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

  it("ends when the peer link fails", async () => {
    const { store, fake, controller } = setup();
    await controller.startCall(thread);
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
        continuesFrom: "codex",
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
      expect(store.getState().phase).toBe("ended");
    });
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
    expect(fake.calls[0]?.body).toEqual({ threadId: "thread-1", sdp: "", engine: "local" });
    controller.toggleMute();
    expect(fake.enabled).toEqual([false]);
    await fake.local.routes?.hear(new Float32Array(4));
    expect(fake.calls.some((call) => call.route.includes("/local/hear"))).toBe(false);
    controller.setMuted(false);
    await fake.local.routes?.hear(new Float32Array(4));
    expect(fake.calls.at(-1)?.route).toBe("/api/personal/voice/local/hear?callId=call-1");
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

describe("the local voice loop", () => {
  const loud = () => Float32Array.from({ length: 1_600 }, (_, index) => 0.3 * Math.sin(index / 3));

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
