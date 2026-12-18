import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { createLocalVoiceLoop, RESUME_REWIND_MS } from "./localVoiceLoop.ts";
import { TURN_CUES, WAITING_AFTER_MS } from "./turnCues.ts";
import type { LocalHearResult, LocalPlaybackEvent } from "./voiceCall.ts";

/**
 * A local call's turn as it plays on a real call: the Haiku reaction, the broker's "Still
 * working.", then the agent's real reply seconds later, with turn cues on.
 */

const ROOM = 0.002;
const VOICE = 0.04;
const ECHO = 0.006;
const tone = (rms: number) =>
  Float32Array.from({ length: 1_600 }, (_, i) => rms * Math.SQRT2 * Math.sin(i / 3));

function call(options: { readonly verdict?: (continues: boolean) => LocalHearResult } = {}) {
  let items: Array<{ id: number; text: string }> = [];
  const events: Array<LocalPlaybackEvent> = [];
  const log: Array<string> = [];
  const state = { playing: null as string | null, startedAt: 0, fromMs: 0 };
  // The call's clock, moved by `hear` (100 ms a chunk).
  let clock = 0;
  let finish: (() => void) | null = null;
  const loop = createLocalVoiceLoop({
    routes: {
      hear: async (_pcm, continues) =>
        options.verdict?.(continues) ?? { turn: !continues, reacted: true },
      speech: async (after) => items.filter((item) => item.id > after),
      audio: async (id) => `reply-${id}`,
      cue: async (kind, index) => `cue:${TURN_CUES[kind][index]}`,
      played: (event) => events.push(event),
    },
    player: {
      play: (mp3, fromMs = 0) =>
        new Promise<void>((resolve) => {
          log.push(fromMs > 0 ? `play ${mp3} from ${fromMs}` : `play ${mp3}`);
          state.playing = mp3;
          state.startedAt = clock;
          state.fromMs = fromMs;
          finish = resolve;
        }),
      stop: () => {
        if (state.playing !== null) log.push(`stop ${state.playing}`);
        state.playing = null;
        const current = finish;
        finish = null;
        current?.();
      },
      positionMs: () => state.fromMs + clock - state.startedAt,
    },
    now: () => clock,
    onHeard: () => undefined,
    onSpeaking: () => undefined,
    cues: { enabled: () => true, replyPending: () => true },
  });
  /** `ms` of mic: the room, the voice's echo while it plays, and William when he talks. */
  const hear = async (ms: number, william = 0) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      loop.push(tone(Math.hypot(ROOM, state.playing === null ? 0 : ECHO, william)));
      clock += 100;
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  return {
    loop,
    events,
    log,
    state,
    hear,
    say: (id: number, text: string) => {
      items = [...items, { id, text }];
    },
    /** The playing clip reaches its end. */
    ends: async () => {
      state.playing = null;
      const current = finish;
      finish = null;
      current?.();
      await vi.advanceTimersByTimeAsync(0);
    },
    reasons: () => events.map((event) => `${event.itemId ?? event.kind} ${event.reason}`),
  };
}

const REACTION = "Got it, asking the agent to dig into the downwind mic thread.";
const STILL = "Still working.";
const REPLY = "The factory is partly in use, and the latest Downwind lessons are in a draft.";

describe("local voice sequence: reaction, Still working, then the real reply", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("plays all three in order, each to its end, and logs every end", async () => {
    const c = call();
    await c.hear(2_000);
    // His turn: accepted, and the reaction stands in for the "Got it" cue.
    await c.hear(1_000, VOICE);
    await c.hear(1_700);
    c.say(1, REACTION);
    c.say(2, STILL);
    await c.hear(400);
    assert.strictEqual(c.state.playing, "reply-1");
    await c.hear(4_000);
    await c.ends();
    assert.strictEqual(c.state.playing, "reply-2");
    await c.hear(1_500);
    await c.ends();
    // Ten quiet seconds while the agent works: one "waiting" cue, then the real reply cuts it.
    await c.hear(WAITING_AFTER_MS + 200);
    assert.match(c.state.playing ?? "", /^cue:/);
    c.say(3, REPLY);
    await c.hear(400);
    assert.strictEqual(c.state.playing, "reply-3");
    await c.hear(6_000);
    await c.ends();
    assert.deepStrictEqual(
      c.log.filter((entry) => entry.startsWith("play reply")),
      ["play reply-1", "play reply-2", "play reply-3"],
    );
    assert.deepStrictEqual(c.reasons(), [
      "1 finished",
      "2 finished",
      "cue superseded",
      "3 finished",
    ]);
    c.loop.stop();
  });

  it("an echo spike during the reaction stops it but loses nothing: it resumes, then the rest plays", async () => {
    const c = call();
    await c.hear(2_000);
    c.say(1, REACTION);
    c.say(2, STILL);
    await c.hear(400);
    await c.hear(2_000);
    // 300 ms over the bar (the speakers' echo spiking, a cough): barge-in stops the reaction.
    await c.hear(300, VOICE);
    assert.strictEqual(c.state.playing, null);
    // Too short to be a turn: once quiet, the reaction plays again from just before the cut.
    await c.hear(1_600);
    const resumed = c.log.find((entry) => entry.startsWith("play reply-1 from"));
    assert.ok(resumed !== undefined, c.log.join("\n"));
    const from = Number(resumed.split(" from ")[1]);
    // It had played about 2.1 s when it stopped; it picks up a little before that.
    assert.ok(from >= 2_000 - RESUME_REWIND_MS && from <= 2_200 - RESUME_REWIND_MS, `from ${from}`);
    await c.ends();
    assert.strictEqual(c.state.playing, "reply-2");
    await c.ends();
    c.say(3, REPLY);
    await c.hear(400);
    assert.strictEqual(c.state.playing, "reply-3");
    const bargeIn = c.events.find((event) => event.reason === "barge-in")!;
    assert.strictEqual(bargeIn.itemId, 1);
    assert.ok(bargeIn.level! > bargeIn.bar!, JSON.stringify(bargeIn));
    assert.deepStrictEqual(c.reasons().slice(0, 4), [
      "1 barge-in",
      "1 resumed",
      "1 finished",
      "2 finished",
    ]);
    c.loop.stop();
  });

  it("words the server hears as no turn (its echo check) resume the reaction too", async () => {
    const c = call({ verdict: () => ({ turn: false }) });
    await c.hear(2_000);
    c.say(1, REACTION);
    c.say(2, STILL);
    await c.hear(2_400);
    // Long enough to send (600 ms), but the server finds only the voice's own words in it.
    await c.hear(600, VOICE);
    await c.hear(1_800);
    assert.ok(
      c.log.some((entry) => entry.startsWith("play reply-1 from")),
      c.log.join("\n"),
    );
    await c.ends();
    assert.strictEqual(c.state.playing, "reply-2");
    assert.deepStrictEqual(c.reasons().slice(0, 3), ["1 barge-in", "1 resumed", "1 finished"]);
    c.loop.stop();
  });

  it("his real turn over the reaction drops it and what was queued behind it; the reply after plays", async () => {
    const c = call();
    await c.hear(2_000);
    c.say(1, REACTION);
    c.say(2, STILL);
    await c.hear(2_400);
    // He takes the floor for a second: an accepted turn.
    await c.hear(1_000, VOICE);
    await c.hear(1_800);
    assert.strictEqual(c.state.playing, null);
    assert.deepStrictEqual(c.reasons(), ["1 barge-in", "1 dropped-for-turn", "2 dropped-for-turn"]);
    // The agent's answer to what he just said plays.
    c.say(3, REPLY);
    await c.hear(400);
    assert.strictEqual(c.state.playing, "reply-3");
    c.loop.stop();
  });

  it("hanging up mid-reply logs it", async () => {
    const c = call();
    await c.hear(2_000);
    c.say(1, REACTION);
    await c.hear(1_000);
    c.loop.stop();
    assert.deepStrictEqual(c.reasons(), ["1 hung-up"]);
  });
});
