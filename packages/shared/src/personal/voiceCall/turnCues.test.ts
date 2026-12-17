import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createLocalVoiceLoop } from "./localVoiceLoop.ts";
import {
  createTurnCues,
  RECEIVED_GRACE_MS,
  TURN_CUE_KINDS,
  TURN_CUES,
  type TurnCueEvent,
  WAITING_AFTER_MS,
} from "./turnCues.ts";

/** A player that "plays" until stopped or finished; nothing reaches a speaker. */
function fakePlayer() {
  const played: Array<string> = [];
  let stops = 0;
  let finish: (() => void) | null = null;
  return {
    played,
    stops: () => stops,
    finish: () => {
      const current = finish;
      finish = null;
      current?.();
    },
    player: {
      play: (mp3: string) =>
        new Promise<void>((resolve) => {
          played.push(mp3);
          finish = resolve;
        }),
      stop: () => {
        stops++;
        const current = finish;
        finish = null;
        current?.();
      },
    },
  };
}

/** Fake time: timers run in order as the test advances; promises settle between them. */
function fakeClock() {
  let now = 0;
  let nextId = 0;
  let timers: Array<{ id: number; at: number; run: () => void }> = [];
  const settle = async () => {
    for (let index = 0; index < 10; index++) await Promise.resolve();
  };
  return {
    now: () => now,
    timers: {
      setTimeout: (run: () => void, ms: number) => {
        const id = ++nextId;
        timers.push({ id, at: now + ms, run });
        return id;
      },
      clearTimeout: (id: never) => {
        timers = timers.filter((timer) => timer.id !== id);
      },
    },
    advance: async (ms: number) => {
      const end = now + ms;
      await settle();
      for (;;) {
        const due = timers
          .filter((timer) => timer.at <= end)
          .toSorted((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        timers = timers.filter((timer) => timer.id !== due.id);
        now = due.at;
        due.run();
        await settle();
      }
      now = end;
    },
  };
}

function machine(options: { pending?: () => boolean; enabled?: () => boolean } = {}) {
  const audio = fakePlayer();
  const events: Array<TurnCueEvent> = [];
  let real = false;
  const clock = fakeClock();
  const cues = createTurnCues({
    player: audio.player,
    timers: clock.timers,
    now: clock.now,
    enabled: options.enabled ?? (() => true),
    replyPending: options.pending ?? (() => false),
    realAudioPlaying: () => real,
    onEvent: (event) => events.push(event),
  });
  for (const kind of TURN_CUE_KINDS)
    TURN_CUES[kind].forEach((_, index) => cues.add({ kind, index, mp3: `${kind}-${index}` }));
  return {
    cues,
    audio,
    events,
    advance: clock.advance,
    played: () => events.filter((event) => event.type === "played"),
    setReal: (next: boolean) => {
      real = next;
    },
  };
}

describe("turn cues", () => {
  it("short turn: one 'received' cue 0.6 s after the turn is accepted", async () => {
    const m = machine();
    m.cues.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS - 1);
    expect(m.played()).toEqual([]);
    await m.advance(1);
    expect(m.played()).toHaveLength(1);
    const [cue] = m.played();
    expect(cue!.kind).toBe("received");
    expect(cue!.at).toBe(RECEIVED_GRACE_MS);
    expect(TURN_CUES.received).toContain((cue as { text: string }).text);
    // Nothing pending afterwards: no waiting cue ever.
    await m.advance(60_000);
    expect(m.played()).toHaveLength(1);
  });

  it("plays no 'received' cue for a turn the voice track already reacted to", async () => {
    const m = machine({ pending: () => true });
    m.cues.turnAccepted(true);
    await m.advance(RECEIVED_GRACE_MS * 3);
    expect(m.played()).toEqual([]);
    // The line stays open: a long quiet wait still gets its "waiting" cue.
    await m.advance(WAITING_AFTER_MS);
    expect(m.played().map((event) => event.kind)).toEqual(["waiting"]);
  });

  it("skips the cue when real reply audio starts within the grace", async () => {
    const m = machine();
    m.cues.turnAccepted();
    await m.advance(400);
    m.cues.realAudioStarting();
    m.setReal(true);
    await m.advance(5_000);
    expect(m.played()).toEqual([]);
    expect(m.audio.played).toEqual([]);
  });

  it("real audio preempts a playing cue at once", async () => {
    const m = machine();
    m.cues.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    expect(m.cues.playing()).toBe(true);
    m.cues.realAudioStarting();
    // Synchronous, with no await: the player is stopped before the real clip is handed to it.
    expect(m.cues.playing()).toBe(false);
    expect(m.audio.stops()).toBe(1);
    expect(m.events.at(-1)).toMatchObject({ type: "cancelled", reason: "real-audio", at: 600 });
  });

  it("waiting: one cue after 10 s of silence while the agent works, then quiet", async () => {
    let working = true;
    const m = machine({ pending: () => working });
    m.cues.turnAccepted();
    // "Sent to the agent." arrives at 1 s and lasts a second.
    await m.advance(1_000);
    m.cues.realAudioStarting();
    m.setReal(true);
    await m.advance(1_000);
    m.setReal(false);
    m.cues.realAudioEnded();
    const waiting = () => m.played().filter((event) => event.kind === "waiting");
    await m.advance(WAITING_AFTER_MS - 1);
    expect(waiting()).toEqual([]);
    await m.advance(1);
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]).toMatchObject({ kind: "waiting", at: 2_000 + WAITING_AFTER_MS });
    m.audio.finish();
    await m.advance(120_000);
    expect(waiting()).toHaveLength(1);
    working = false;
  });

  it("no waiting cue when the agent isn't working (small talk, or the reply came)", async () => {
    const m = machine({ pending: () => false });
    m.cues.turnAccepted();
    await m.advance(100);
    m.cues.realAudioStarting();
    m.cues.realAudioEnded();
    await m.advance(60_000);
    expect(m.played()).toEqual([]);
  });

  it("long turn (>30 s, in pieces): nothing while he talks, then the usual grace", async () => {
    const m = machine({ pending: () => true });
    m.cues.userSpeechStarted();
    // 35 s of talk; the 30 s piece is sent mid-turn and is not a turn.
    await m.advance(35_000);
    expect(m.played()).toEqual([]);
    m.cues.userSpeechEnded();
    // Parakeet takes a moment; then the joined turn is accepted.
    await m.advance(700);
    m.cues.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    expect(m.played().map((event) => event.kind)).toEqual(["received"]);
    expect(m.played()[0]!.at).toBe(35_700 + RECEIVED_GRACE_MS);
  });

  it("interrupted: William talking stops the cue and its timers", async () => {
    const m = machine({ pending: () => true });
    m.cues.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    expect(m.cues.playing()).toBe(true);
    m.cues.userSpeechStarted();
    expect(m.cues.playing()).toBe(false);
    expect(m.events.at(-1)).toMatchObject({ type: "cancelled", reason: "user-speech" });
    await m.advance(60_000);
    expect(m.played()).toHaveLength(1);
  });

  it("superseded: a newer turn replaces the older one's grace", async () => {
    const m = machine();
    m.cues.turnAccepted();
    await m.advance(300);
    m.cues.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    expect(m.played().map((event) => event.at)).toEqual([300 + RECEIVED_GRACE_MS]);
  });

  it("failed turn, mute and hang-up cancel at once and stay quiet", async () => {
    for (const reason of ["error", "muted", "hung-up", "reconnect"]) {
      const m = machine({ pending: () => true });
      m.cues.turnAccepted();
      await m.advance(RECEIVED_GRACE_MS);
      expect(m.cues.playing()).toBe(true);
      m.cues.cancel(reason);
      expect(m.cues.playing()).toBe(false);
      expect(m.events.at(-1)).toMatchObject({ type: "cancelled", reason });
      await m.advance(60_000);
      expect(m.played()).toHaveLength(1);
    }
  });

  it("the setting off (or muted) plays nothing", async () => {
    const m = machine({ enabled: () => false, pending: () => true });
    m.cues.turnAccepted();
    await m.advance(60_000);
    expect(m.played()).toEqual([]);
    expect(m.events.map((event) => event.type)).toEqual(["skipped", "skipped"]);
  });

  it("without audio output or clips, a cue is skipped and nothing breaks", async () => {
    const m = fakeClock();
    const empty = createTurnCues({
      player: { play: () => Promise.reject(new Error("no output")), stop: () => undefined },
      timers: m.timers,
      now: m.now,
      enabled: () => true,
      replyPending: () => false,
      realAudioPlaying: () => false,
    });
    empty.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    expect(empty.playing()).toBe(false);
    empty.add({ kind: "received", index: 0, mp3: "clip" });
    empty.turnAccepted();
    await m.advance(RECEIVED_GRACE_MS);
    // The player refused: the cue ends itself.
    await m.advance(0);
    expect(empty.playing()).toBe(false);
  });

  it("shuffles and never plays the same clip twice in a row", async () => {
    const m = machine();
    for (let turn = 0; turn < 200; turn++) {
      m.cues.turnAccepted();
      await m.advance(RECEIVED_GRACE_MS);
      m.audio.finish();
      await m.advance(0);
    }
    const texts = m.played().map((event) => (event as { text: string }).text);
    expect(texts).toHaveLength(200);
    for (let index = 1; index < texts.length; index++)
      expect(texts[index]).not.toBe(texts[index - 1]);
    expect(new Set(texts)).toEqual(new Set(TURN_CUES.received));
  });

  it("phrases never claim progress, agreement or approval", () => {
    const banned = /\b(done|sure|yes|will do|i'll|finished|approved|on it|working on)\b/i;
    for (const kind of TURN_CUE_KINDS) {
      expect(TURN_CUES[kind].length).toBeGreaterThanOrEqual(6);
      for (const text of TURN_CUES[kind]) {
        expect(text).not.toMatch(banned);
        // Two words or more, so the server can recognise the cue's echo.
        expect(text.split(/[\s-]+/).filter(Boolean).length).toBeGreaterThanOrEqual(2);
      }
    }
  });
});

describe("turn cues in the local voice loop", () => {
  const quiet = () => Float32Array.from({ length: 1_600 }, (_, index) => 0.001 * Math.sin(index));
  const normal = () => Float32Array.from({ length: 1_600 }, (_, i) => 0.02 * Math.sin(i / 3));
  /** William says a short sentence and stops: the detector's end-of-turn wait included. */
  const speak = (loop: { push: (chunk: Float32Array) => void }) => {
    for (let index = 0; index < 10; index++) loop.push(quiet());
    for (let index = 0; index < 10; index++) loop.push(normal());
    for (let index = 0; index < 16; index++) loop.push(quiet());
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function loopHarness(options: { cues?: boolean; working?: () => boolean } = {}) {
    const audio = fakePlayer();
    const events: Array<TurnCueEvent> = [];
    const heard: Array<{ continues: boolean; alsoSaid: ReadonlyArray<string> | undefined }> = [];
    const cueFetches: Array<string> = [];
    let speaking = 0;
    let items: Array<{ id: number; text: string }> = [];
    let audioReady: Array<() => void> = [];
    let audioHeld = false;
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (_pcm, continues, alsoSaid) => {
          heard.push({ continues, alsoSaid });
          return { turn: !continues };
        },
        speech: async (after) => items.filter((item) => item.id > after),
        audio: (id) =>
          audioHeld
            ? new Promise((resolve) => audioReady.push(() => resolve(`real-${id}`)))
            : Promise.resolve(`real-${id}`),
        cue: async (kind, index) => {
          cueFetches.push(`${kind}-${index}`);
          return `cue:${TURN_CUES[kind][index]}`;
        },
      },
      player: audio.player,
      onHeard: () => undefined,
      onSpeaking: () => speaking++,
      cues:
        options.cues === false
          ? undefined
          : {
              enabled: () => true,
              replyPending: options.working ?? (() => false),
              onEvent: (event) => events.push(event),
            },
    });
    return {
      loop,
      audio,
      events,
      heard,
      cueFetches,
      speaking: () => speaking,
      say: (id: number, text: string, held = false) => {
        audioHeld = held;
        items = [...items, { id, text }];
      },
      /** Kokoro finishes rendering a held reply. */
      rendered: () => {
        for (const ready of audioReady) ready();
        audioReady = [];
      },
    };
  }

  it("loads every clip in the background, one at a time while idle", async () => {
    const h = loopHarness();
    await vi.advanceTimersByTimeAsync(400 * 20);
    expect(h.cueFetches).toHaveLength(TURN_CUES.received.length + TURN_CUES.waiting.length);
    h.loop.stop();
  });

  it("plays 'received' after the grace, then the real reply preempts it, with no mic feedback", async () => {
    const h = loopHarness();
    await vi.advanceTimersByTimeAsync(400 * 20);
    speak(h.loop);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.heard).toEqual([{ continues: false, alsoSaid: undefined }]);
    // Accepted at 8 s (the clips loaded first); the cue follows the grace exactly.
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS);
    expect(h.audio.played).toHaveLength(1);
    expect(h.audio.played[0]).toMatch(/^cue:/);
    expect(h.events.find((event) => event.type === "played")!.at).toBe(8_000 + RECEIVED_GRACE_MS);
    // A cue is not the voice speaking: the call bar and transcript don't see it.
    expect(h.speaking()).toBe(0);

    // "Sent to the agent." arrives while the cue still plays.
    h.say(1, "Sent to the agent.");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.events.at(-1)).toMatchObject({ type: "cancelled", reason: "real-audio" });
    expect(h.audio.played.at(-1)).toBe("real-1");
    expect(h.speaking()).toBeGreaterThan(0);
    h.audio.finish();
    await vi.advanceTimersByTimeAsync(0);

    // William's next words carry the cue's phrase so its echo isn't taken as him.
    speak(h.loop);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.heard.at(-1)!.alsoSaid).toHaveLength(1);
    h.loop.stop();
  });

  it("never delays the first real reply: a reply ready in the grace plays with no cue", async () => {
    const h = loopHarness();
    await vi.advanceTimersByTimeAsync(400 * 20);
    h.say(1, "Sent to the agent.", true);
    speak(h.loop);
    // The reply is listed and Kokoro finishes it 400 ms into the grace.
    await vi.advanceTimersByTimeAsync(400);
    h.rendered();
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS + 400);
    expect(h.audio.played).toEqual(["real-1"]);
    h.loop.stop();
  });

  it("muting or hanging up stops a cue at once", async () => {
    const h = loopHarness();
    await vi.advanceTimersByTimeAsync(400 * 20);
    speak(h.loop);
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS);
    expect(h.audio.played).toHaveLength(1);
    h.loop.quietCues();
    expect(h.events.at(-1)).toMatchObject({ type: "cancelled", reason: "muted" });
    speak(h.loop);
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS);
    expect(h.audio.played).toHaveLength(2);
    h.loop.stop();
    expect(h.events.at(-1)).toMatchObject({ type: "cancelled", reason: "hung-up" });
  });

  it("without the setting the loop plays and fetches no cue", async () => {
    const h = loopHarness({ cues: false });
    await vi.advanceTimersByTimeAsync(400 * 20);
    speak(h.loop);
    await vi.advanceTimersByTimeAsync(WAITING_AFTER_MS * 2);
    expect(h.cueFetches).toEqual([]);
    expect(h.audio.played).toEqual([]);
    h.loop.stop();
  });
});
