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
