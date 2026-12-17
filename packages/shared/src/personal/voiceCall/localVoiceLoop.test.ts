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

  it("never starts a reply while he is talking, and drops it once his turn is in", async () => {
    const h = speakerHarness({ echo: 0.006 });
    for (let index = 0; index < 20; index++) h.hear();
    // He starts talking; the answer to what he said before arrives mid-sentence.
    for (let index = 0; index < 5; index++) h.hear(VOICE);
    h.say(1);
    await vi.advanceTimersByTimeAsync(400);
    for (let index = 0; index < 5; index++) h.hear(VOICE);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.log).toEqual([]);
    // He stops: his turn goes in, and the stale answer is not read over the new one.
    for (let index = 0; index < 16; index++) h.hear();
    await vi.advanceTimersByTimeAsync(800);
    expect(h.posted).toEqual([false]);
    expect(h.log).toEqual([]);
    // The answer to his turn plays.
    h.say(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.log).toEqual(["play real-2"]);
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
