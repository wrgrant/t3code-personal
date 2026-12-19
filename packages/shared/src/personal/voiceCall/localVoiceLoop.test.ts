import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createLocalVoiceLoop } from "./localVoiceLoop.ts";
import { RECEIVED_GRACE_MS, TURN_CUES } from "./turnCues.ts";

/** A player that refuses the clips `refuse` names, as the desktop refused every reply's source. */
function refusingPlayer(refuse: (mp3: string) => boolean) {
  const played: Array<string> = [];
  let finish: (() => void) | null = null;
  return {
    played,
    finish: () => {
      const current = finish;
      finish = null;
      current?.();
    },
    player: {
      play: (mp3: string) =>
        new Promise<void>((resolve, reject) => {
          played.push(mp3);
          if (refuse(mp3))
            reject(
              new DOMException(
                "Failed to load because no supported source was found.",
                "NotSupportedError",
              ),
            );
          else finish = resolve;
        }),
      stop: () => {
        const current = finish;
        finish = null;
        current?.();
      },
    },
  };
}

const quiet = () => Float32Array.from({ length: 1_600 }, (_, index) => 0.001 * Math.sin(index));
const normal = () => Float32Array.from({ length: 1_600 }, (_, i) => 0.02 * Math.sin(i / 3));

function harness(options: { refuse: (mp3: string) => boolean; cues?: boolean }) {
  const audio = refusingPlayer(options.refuse);
  const problems: Array<string | null> = [];
  let items: Array<{ id: number; text: string }> = [];
  const loop = createLocalVoiceLoop({
    routes: {
      hear: async (_pcm, continues) => ({ turn: !continues }),
      speech: async (after) => items.filter((item) => item.id > after),
      audio: async (id) => `real-${id}`,
      cue: async (kind, index) => `cue:${TURN_CUES[kind][index]}`,
    },
    player: audio.player,
    onHeard: () => undefined,
    onSpeaking: () => undefined,
    onPlaybackProblem: (problem) => problems.push(problem),
    cues: options.cues === true ? { enabled: () => true, replyPending: () => false } : undefined,
  });
  return {
    loop,
    audio,
    problems,
    say: (id: number) => {
      items = [...items, { id, text: `reply ${id}` }];
    },
    speak: () => {
      for (let index = 0; index < 10; index++) loop.push(quiet());
      for (let index = 0; index < 10; index++) loop.push(normal());
      for (let index = 0; index < 16; index++) loop.push(quiet());
    },
  };
}

describe("local voice loop playback problems", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a reply the player refuses is reported with the reason, not swallowed", async () => {
    const h = harness({ refuse: (mp3) => mp3 === "real-1" });
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.audio.played).toEqual(["real-1"]);
    expect(h.problems).toHaveLength(1);
    expect(h.problems[0]).toMatch(/NotSupportedError/);
    expect(h.problems[0]).toMatch(/no supported source/);

    // The next reply still plays, and once one plays through the problem clears.
    h.say(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.audio.played).toEqual(["real-1", "real-2"]);
    h.audio.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.problems).toEqual([h.problems[0], null]);
    h.loop.stop();
  });

  it("a reply that plays leaves nothing to report", async () => {
    const h = harness({ refuse: () => false });
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    h.audio.finish();
    await vi.advanceTimersByTimeAsync(400);
    expect(h.problems).toEqual([]);
    h.loop.stop();
  });

  it("a turn cue the player refuses is reported too", async () => {
    const h = harness({ refuse: (mp3) => mp3.startsWith("cue:"), cues: true });
    // Every clip loads while idle, then a turn is accepted and its cue plays after the grace.
    await vi.advanceTimersByTimeAsync(400 * 20);
    h.speak();
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS);
    expect(h.audio.played).toHaveLength(1);
    expect(h.problems).toHaveLength(1);
    expect(h.problems[0]).toMatch(/turn cue/);
    h.loop.stop();
  });
});

/**
 * Barge-in over the speakers. The mic hears the room, the voice's echo (scaled by the player's
 * volume, as a duck turns it down), and William. Levels are RMS per 100 ms chunk.
 */
describe("local voice loop barge-in", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const ROOM = 0.002;
  /** His normal speaking level at the laptop mic. */
  const VOICE = 0.04;
  const tone = (rmsLevel: number) =>
    Float32Array.from({ length: 1_600 }, (_, i) => rmsLevel * Math.SQRT2 * Math.sin(i / 3));

  function speakerHarness(options: { echo: number; cues?: boolean }) {
    let items: Array<{ id: number; text: string }> = [];
    let finish: (() => void) | null = null;
    const log: Array<string> = [];
    const state = { playing: null as string | null, volume: 1 };
    const posted: Array<boolean> = [];
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (_pcm, continues) => {
          posted.push(continues);
          return { turn: !continues };
        },
        speech: async (after) => items.filter((item) => item.id > after),
        audio: async (id) => `real-${id}`,
        cue: async (kind, index) => `cue:${TURN_CUES[kind][index]}`,
      },
      player: {
        play: (mp3) =>
          new Promise<void>((resolve) => {
            log.push(`play ${mp3}`);
            state.playing = mp3;
            state.volume = 1;
            finish = resolve;
          }),
        stop: () => {
          if (state.playing !== null) log.push(`stop ${state.playing}`);
          state.playing = null;
          state.volume = 1;
          const current = finish;
          finish = null;
          current?.();
        },
        duck: (ducked) => {
          state.volume = ducked ? 0.2 : 1;
          if (state.playing !== null) log.push(ducked ? "duck" : "unduck");
        },
      },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      cues: options.cues === true ? { enabled: () => true, replyPending: () => false } : undefined,
    });
    /** One 100 ms mic chunk: the room, the voice's echo if it plays, and William if he talks. */
    const hear = (william = 0) => {
      const echo = state.playing === null ? 0 : options.echo * state.volume;
      loop.push(tone(Math.hypot(ROOM, echo, william)));
    };
    return {
      loop,
      log,
      state,
      posted,
      hear,
      say: (id: number) => {
        items = [...items, { id, text: `reply ${id}` }];
      },
      finishClip: () => {
        state.playing = null;
        const current = finish;
        finish = null;
        current?.();
      },
    };
  }

  /** A reply playing after a quiet start, so the room's floor is learned. */
  async function replyPlaying(echo: number, options: { cues?: boolean } = {}) {
    const h = speakerHarness({ echo, ...options });
    for (let index = 0; index < 20; index++) h.hear();
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.state.playing).toBe("real-1");
    return h;
  }

  it("his speech over a reply ducks it in 100 ms and stops it in 200 ms", async () => {
    // Echo cancelled down to a whisper of the voice.
    const h = await replyPlaying(0.006);
    for (let index = 0; index < 30; index++) h.hear();
    expect(h.log).toEqual(["play real-1"]);
    h.hear(VOICE);
    expect(h.log).toEqual(["play real-1", "duck"]);
    expect(h.state.volume).toBe(0.2);
    h.hear(VOICE);
    expect(h.log).toEqual(["play real-1", "duck", "stop real-1"]);
    h.loop.stop();
  });

  it("hears him over loud, uncancelled echo too", async () => {
    // Echo nearly as loud as he is: the bar learns it, and he still gets through within 250 ms.
    const h = await replyPlaying(0.02);
    for (let index = 0; index < 30; index++) h.hear();
    const before = h.log.length;
    h.hear(VOICE);
    h.hear(VOICE);
    expect(h.log.slice(before)).toContain("stop real-1");
    h.loop.stop();
  });

  it("the reply's own echo at speaker level never stops it", async () => {
    for (const echo of [0.006, 0.02, 0.05]) {
      const h = await replyPlaying(echo);
      for (let index = 0; index < 100; index++) h.hear();
      expect(h.state.playing).toBe("real-1");
      expect(h.log.filter((entry) => entry.startsWith("stop"))).toEqual([]);
      // At most one brief duck while the bar learns a loud echo, and the volume comes back.
      expect(h.log.filter((entry) => entry === "duck").length).toBeLessThanOrEqual(1);
      expect(h.state.volume).toBe(1);
      h.loop.stop();
    }
  });

  it("never starts a reply while he is talking, and plays it once his turn is in", async () => {
    const h = speakerHarness({ echo: 0.006 });
    for (let index = 0; index < 20; index++) h.hear();
    // He starts talking; a reply arrives mid-sentence (on a real call, a finished follow-up).
    for (let index = 0; index < 5; index++) h.hear(VOICE);
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    for (let index = 0; index < 5; index++) h.hear(VOICE);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.log).toEqual([]);
    // He stops: his turn goes in, and the reply that waited for him plays rather than being lost.
    for (let index = 0; index < 16; index++) h.hear();
    await vi.advanceTimersByTimeAsync(800);
    expect(h.posted).toEqual([false]);
    expect(h.log).toEqual(["play real-1"]);
    h.loop.stop();
  });

  it("a reply held through a cough plays once he is quiet", async () => {
    const h = speakerHarness({ echo: 0.006 });
    for (let index = 0; index < 20; index++) h.hear();
    h.hear(VOICE);
    h.hear(VOICE);
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.log).toEqual([]);
    for (let index = 0; index < 16; index++) h.hear();
    await vi.advanceTimersByTimeAsync(400);
    expect(h.posted).toEqual([]);
    expect(h.log).toEqual(["play real-1"]);
    h.loop.stop();
  });

  it("a turn cue stops when he talks over it", async () => {
    const h = speakerHarness({ echo: 0.006, cues: true });
    // Every cue clip loads while idle, then a turn is accepted and its cue plays after the grace.
    await vi.advanceTimersByTimeAsync(400 * 20);
    for (let index = 0; index < 20; index++) h.hear();
    for (let index = 0; index < 10; index++) h.hear(VOICE);
    for (let index = 0; index < 16; index++) h.hear();
    await vi.advanceTimersByTimeAsync(RECEIVED_GRACE_MS);
    expect(h.state.playing).toMatch(/^cue:/);
    const cue = h.state.playing;
    h.hear(VOICE);
    expect(h.log.at(-1)).toBe("duck");
    h.hear(VOICE);
    expect(h.log.at(-1)).toBe(`stop ${cue}`);
    h.loop.stop();
  });
});

/**
 * A reply a sentence at a time: the reaction, then each sentence, each fetched while the one
 * before plays, so the next starts the moment one ends. `synthMs` is how long the server takes to
 * have an item's audio; a streaming player gets each item in two parts.
 */
describe("local voice loop: sentences back to back", () => {
  const ROOM = 0.002;
  const VOICE = 0.04;
  const tone = (rmsLevel: number) =>
    Float32Array.from({ length: 1_600 }, (_, i) => rmsLevel * Math.SQRT2 * Math.sin(i / 3));

  /** Fake time: the loop's timers and the server's synthesis run in order as the test advances. */
  function fakeClock() {
    let now = 0;
    let nextId = 0;
    let timers: Array<{ id: number; at: number; run: () => void }> = [];
    const settle = async () => {
      for (let index = 0; index < 20; index++) await Promise.resolve();
    };
    const clock = {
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
      settle,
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
        await settle();
      },
    };
    return clock;
  }

  function sentenceHarness(options: { readonly stream: boolean; readonly synthMs: number }) {
    const clock = fakeClock();
    let items: Array<{ id: number; text: string }> = [];
    const log: Array<string> = [];
    const fetches: Array<string> = [];
    let playing: string | null = null;
    let finish: (() => void) | null = null;
    const later = <A>(value: A, ms: number) =>
      new Promise<A>((resolve) => clock.timers.setTimeout(() => resolve(value), ms));
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async (_pcm, continues) => ({ turn: !continues }),
        speech: async (after) => items.filter((item) => item.id > after),
        audio: (id) => {
          fetches.push(`clip ${id}`);
          return later(`${id}`, options.synthMs);
        },
        ...(options.stream
          ? {
              audioPart: (id: number, from: number) => {
                fetches.push(`part ${id}@${from}`);
                return later(
                  from === 0
                    ? { mp3: `${id}a`, next: 1, done: false }
                    : { mp3: `${id}b`, next: 2, done: true },
                  options.synthMs / 2,
                );
              },
            }
          : {}),
      },
      player: {
        play: (mp3) =>
          new Promise<void>((resolve) => {
            log.push(`${clock.now()} play ${mp3}`);
            playing = mp3;
            finish = resolve;
          }),
        ...(options.stream
          ? {
              playStream: async (first: string, next: () => Promise<string | null>) => {
                log.push(`${clock.now()} play ${first}`);
                playing = first;
                const ended = new Promise<void>((resolve) => {
                  finish = resolve;
                });
                for (let part = await next(); part !== null; part = await next())
                  log.push(`${clock.now()} part ${part}`);
                await ended;
              },
            }
          : {}),
        stop: () => {
          if (playing !== null) log.push(`${clock.now()} stop ${playing}`);
          playing = null;
          const current = finish;
          finish = null;
          current?.();
        },
      },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      timers: clock.timers,
      now: clock.now,
    });
    return {
      loop,
      advance: clock.advance,
      log,
      fetches,
      playing: () => playing,
      say: (...ids: ReadonlyArray<number>) => {
        items = [...items, ...ids.map((id) => ({ id, text: `sentence ${id}` }))];
      },
      /** The playing clip reaches its end. */
      end: async () => {
        log.push(`${clock.now()} end ${playing}`);
        playing = null;
        const current = finish;
        finish = null;
        current?.();
        await clock.settle();
      },
      hear: (william = 0) => loop.push(tone(Math.hypot(ROOM, william))),
    };
  }

  it("plays the reaction, then each sentence the moment the one before ends", async () => {
    const h = sentenceHarness({ stream: false, synthMs: 300 });
    h.say(1);
    await h.advance(700);
    expect(h.log).toEqual(["700 play 1"]);
    // The real reply's sentences arrive while the reaction plays: never cut, fetched meanwhile.
    h.say(2, 3);
    await h.advance(1_300);
    expect(h.fetches).toEqual(["clip 1", "clip 2"]);
    await h.end();
    await h.advance(1_000);
    await h.end();
    expect(h.log).toEqual(["700 play 1", "2000 end 1", "2000 play 2", "3000 end 2", "3000 play 3"]);
    expect(h.fetches).toEqual(["clip 1", "clip 2", "clip 3"]);
    h.loop.stop();
  });

  it("streams each sentence's parts as they come, and the next starts with no gap", async () => {
    const h = sentenceHarness({ stream: true, synthMs: 200 });
    h.say(1, 2);
    await h.advance(600);
    // The first part plays before the item is fully synthesized; the next item is on its way.
    expect(h.log).toEqual(["500 play 1a", "600 part 1b"]);
    await h.advance(400);
    await h.end();
    await h.advance(100);
    expect(h.log).toEqual([
      "500 play 1a",
      "600 part 1b",
      "1000 end 1a",
      "1000 play 2a",
      "1000 part 2b",
    ]);
    expect(h.fetches).toEqual(["part 1@0", "part 1@1", "part 2@0", "part 2@1"]);
    h.loop.stop();
  });

  it("barge-in stops the sentence playing and drops every one queued", async () => {
    const h = sentenceHarness({ stream: true, synthMs: 200 });
    for (let index = 0; index < 20; index++) h.hear();
    h.say(1, 2, 3);
    await h.advance(1_000);
    expect(h.playing()).toBe("1a");
    h.hear(VOICE);
    h.hear(VOICE);
    expect(h.log.at(-1)).toBe("1000 stop 1a");
    for (let index = 0; index < 5; index++) h.hear(VOICE);
    for (let index = 0; index < 16; index++) h.hear();
    await h.advance(2_000);
    expect(h.log.filter((entry) => entry.includes("play"))).toEqual(["500 play 1a"]);
    expect(h.playing()).toBeNull();
    h.loop.stop();
  });

  it("skip stops the playing reply, drops its queued and prefetched chunks, logs skipped, and plays the next reply", async () => {
    let now = 0;
    let nextTimer = 1;
    const pending = new Map<number, { at: number; run: () => void }>();
    const flush = async () => {
      for (let step = 0; step < 10; step++) await Promise.resolve();
    };
    const advance = async (ms: number) => {
      const until = now + ms;
      while (true) {
        await flush();
        let soonest: [number, { at: number; run: () => void }] | null = null;
        for (const entry of pending.entries())
          if (entry[1].at <= until && (soonest === null || entry[1].at < soonest[1].at))
            soonest = entry;
        if (soonest === null) break;
        pending.delete(soonest[0]);
        now = soonest[1].at;
        soonest[1].run();
      }
      now = until;
      await flush();
    };

    let items: Array<{ id: number; text: string; replyId?: string }> = [];
    const log: Array<string> = [];
    const ended: Array<{ itemId: number; replyId?: string; reason: string }> = [];
    const skippedRoutes: Array<{ itemId: number | undefined; replyId: string | null | undefined }> =
      [];
    const heard: Array<boolean> = [];
    let skippedCallbacks = 0;
    let finish: (() => void) | null = null;
    let playing: string | null = null;
    const loop = createLocalVoiceLoop({
      routes: {
        hear: async () => {
          heard.push(true);
          return { turn: true };
        },
        speech: async (after) => items.filter((item) => item.id > after),
        audio: async (id) => `clip-${id}`,
        skip: async (itemId, replyId) => {
          skippedRoutes.push({ itemId, replyId });
        },
      },
      player: {
        play: (mp3) =>
          new Promise<void>((resolve) => {
            log.push(`play ${mp3}`);
            playing = mp3;
            finish = resolve;
          }),
        stop: () => {
          if (playing !== null) log.push(`stop ${playing}`);
          playing = null;
          const done = finish;
          finish = null;
          done?.();
        },
      },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      onSkipped: () => {
        skippedCallbacks++;
      },
      onPlaybackEnd: (event) => ended.push(event),
      pollMs: 100,
      timers: {
        setTimeout: (run, ms) => {
          const id = nextTimer++;
          pending.set(id, { at: now + ms, run });
          return id;
        },
        clearTimeout: (id: never) => {
          pending.delete(id as unknown as number);
        },
      },
    });

    items = [
      { id: 1, text: "First sentence of reply A.", replyId: "msg-a" },
      { id: 2, text: "Second sentence of reply A.", replyId: "msg-a" },
      { id: 3, text: "First sentence of reply B.", replyId: "msg-b" },
    ];
    await advance(150);
    expect(playing).toBe("clip-1");

    // Skip reply A: stops clip-1, drops clip-2 (same replyId), plays clip-3 (next reply).
    loop.skip();
    await advance(150);
    expect(log).toEqual(["play clip-1", "stop clip-1", "play clip-3"]);
    expect(ended).toEqual([{ itemId: 1, replyId: "msg-a", reason: "skipped" }]);
    expect(skippedRoutes).toEqual([{ itemId: 1, replyId: "msg-a" }]);
    expect(skippedCallbacks).toBe(1);
    expect(heard).toEqual([]);

    // Late streamed chunk for reply A is also dropped.
    items = [...items, { id: 4, text: "Late chunk of reply A.", replyId: "msg-a" }];
    await advance(150);
    const current = finish as (() => void) | null;
    playing = null;
    finish = null;
    current?.();
    await advance(150);
    expect(log).toEqual(["play clip-1", "stop clip-1", "play clip-3"]);
    expect(ended).toEqual([
      { itemId: 1, replyId: "msg-a", reason: "skipped" },
      { itemId: 3, replyId: "msg-b", reason: "finished" },
    ]);
    loop.stop();
  });

  it("setMuted(true) mid-utterance flushes the turn immediately and ignores subsequent audio until unmuted", async () => {
    const posts: Array<{ continues: boolean; samples: number }> = [];
    let releaseHear: (() => void) | null = null;
    const loop = createLocalVoiceLoop({
      routes: {
        hear: (pcm, continues) => {
          posts.push({ continues, samples: pcm.length });
          return new Promise<{ turn: boolean }>((resolve) => {
            releaseHear = () => resolve({ turn: true });
          });
        },
        speech: async () => [],
        audio: async () => null,
      },
      player: { play: async () => undefined, stop: () => undefined },
      onHeard: () => undefined,
      onSpeaking: () => undefined,
      pollMs: 60_000,
    });

    const quiet = () => new Float32Array(1600);
    const speech = () => new Float32Array(1600).fill(0.05);
    for (let i = 0; i < 10; i++) loop.push(quiet());
    // Muting while silent sends nothing and returns null.
    expect(loop.setMuted(true)).toBeNull();
    for (let i = 0; i < 6; i++) loop.push(speech());
    expect(posts).toEqual([]);

    // Unmute, speak mid-utterance, then mute: flushes buffered speech and ignores post-mute chunks.
    expect(loop.setMuted(false)).toBeNull();
    for (let i = 0; i < 6; i++) loop.push(speech());
    expect(posts).toEqual([]);
    const flushed = loop.setMuted(true);
    expect(flushed).not.toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.continues).toBe(false);
    expect(posts[0]?.samples).toBeGreaterThan(0);

    // Post-mute audio is ignored.
    for (let i = 0; i < 10; i++) loop.push(speech());
    for (let i = 0; i < 16; i++) loop.push(quiet());
    expect(posts).toHaveLength(1);

    releaseHear!();
    await flushed;
    loop.stop();
  });
});
