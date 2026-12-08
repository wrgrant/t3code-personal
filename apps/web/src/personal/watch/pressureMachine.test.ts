import { describe, expect, it } from "vite-plus/test";

import {
  advancePressure,
  DEFAULT_PRESSURE_TIMES as TIMES,
  type FinishedWatch,
  INITIAL_PRESSURE,
  MINUTE_MS,
  type PressureState,
  snoozePressure,
  viewPressure,
} from "./pressureMachine";

const A: FinishedWatch = { key: "env:a", finishedAt: "2026-12-08T10:00:00.000Z" };
const B: FinishedWatch = { key: "env:b", finishedAt: "2026-12-08T09:50:00.000Z" };

/** Ticks once a second for `ms`, as the host does. */
function run(
  state: PressureState,
  ms: number,
  options: {
    active?: boolean;
    finished?: ReadonlyArray<FinishedWatch>;
    openKey?: string | null;
    start?: number;
  } = {},
): PressureState {
  let next = state;
  const start = options.start ?? next.lastTickAt ?? 0;
  for (let t = 0; t <= ms; t += 1_000) {
    next = advancePressure(next, {
      now: start + t,
      active: options.active ?? true,
      finished: options.finished ?? [A],
      openKey: options.openKey ?? null,
    });
  }
  return next;
}

const stageOf = (state: PressureState, key = A.key, lockBlocked = false) =>
  viewPressure(state, TIMES, { lockBlocked }).rows[key]?.stage;

describe("watch pressure stages", () => {
  it("holds the dot for 2 min, tints to 5, pulses to 8, then locks", () => {
    let state = run(INITIAL_PRESSURE, 2 * MINUTE_MS - 1_000);
    expect(stageOf(state)).toBe("dot");
    state = run(state, 1_000);
    expect(stageOf(state)).toBe("tint");
    state = run(state, 3 * MINUTE_MS - 1_000);
    expect(stageOf(state)).toBe("tint");
    state = run(state, 1_000);
    expect(stageOf(state)).toBe("pulse");
    state = run(state, 3 * MINUTE_MS);
    expect(stageOf(state)).toBe("lock");
    expect(viewPressure(state, TIMES, { lockBlocked: false }).lockList).toEqual([A.key]);
  });

  it("raises the tint continuously from 0 at 2 min to 1 at 5 min", () => {
    const tintAt = (minutes: number) =>
      viewPressure(run(INITIAL_PRESSURE, minutes * MINUTE_MS), TIMES, { lockBlocked: false }).rows[
        A.key
      ]!.tint;
    expect(tintAt(1)).toBe(0);
    expect(tintAt(2.5)).toBeCloseTo(1 / 6, 2);
    expect(tintAt(3.5)).toBeCloseTo(0.5, 2);
    expect(tintAt(6)).toBe(1);
  });

  it("pauses while the window is blurred or hidden, and resumes where it stopped", () => {
    let state = run(INITIAL_PRESSURE, 3 * MINUTE_MS);
    expect(stageOf(state)).toBe("tint");
    // An hour in another app: the tick at blur marks the window inactive, so nothing counts.
    state = run(state, 60 * MINUTE_MS, { active: false });
    expect(stageOf(state)).toBe("tint");
    expect(state.tracked[A.key]!.elapsedMs).toBe(3 * MINUTE_MS);
    state = run(state, 2 * MINUTE_MS);
    expect(stageOf(state)).toBe("pulse");
  });

  it("caps a long gap between ticks (sleep, throttled timer) at a few seconds", () => {
    let state = run(INITIAL_PRESSURE, 1_000);
    state = advancePressure(state, {
      now: state.lastTickAt! + 30 * MINUTE_MS,
      active: true,
      finished: [A],
      openKey: null,
    });
    expect(stageOf(state)).toBe("dot");
  });

  it("snooze holds the lock 5 min of active time with the row still pulsing, then locks again", () => {
    let state = run(INITIAL_PRESSURE, 8 * MINUTE_MS);
    expect(stageOf(state)).toBe("lock");
    state = snoozePressure(state, TIMES);
    expect(stageOf(state)).toBe("pulse");
    expect(viewPressure(state, TIMES, { lockBlocked: false }).lockList).toEqual([]);
    state = run(state, 10 * MINUTE_MS, { active: false });
    state = run(state, 5 * MINUTE_MS - 2_000);
    expect(stageOf(state)).toBe("pulse");
    state = run(state, 2_000);
    expect(stageOf(state)).toBe("lock");
  });

  it("opening the thread clears it, and only a newer finish starts it again from zero", () => {
    let state = run(INITIAL_PRESSURE, 9 * MINUTE_MS);
    expect(stageOf(state)).toBe("lock");
    state = run(state, 1_000, { openKey: A.key });
    expect(state.tracked).toEqual({});
    // Opened, so it is no longer an unseen finish.
    state = run(state, MINUTE_MS, { finished: [] });
    const next = { ...A, finishedAt: "2026-12-08T10:30:00.000Z" };
    state = run(state, 1_000, { finished: [next] });
    expect(stageOf(state)).toBe("dot");
    expect(state.tracked[A.key]!.elapsedMs).toBeLessThan(2_000);
  });

  it("never escalates the thread on screen", () => {
    const state = run(INITIAL_PRESSURE, 10 * MINUTE_MS, { openKey: A.key });
    expect(stageOf(state)).toBeUndefined();
  });

  it("restarts the clock when the thread finishes again", () => {
    let state = run(INITIAL_PRESSURE, 6 * MINUTE_MS);
    state = run(state, 1_000, {
      finished: [{ ...A, finishedAt: "2026-12-08T10:20:00.000Z" }],
    });
    expect(stageOf(state)).toBe("dot");
  });

  it("lists every finished watched thread on the lock card, oldest finish first", () => {
    let state = run(INITIAL_PRESSURE, 8 * MINUTE_MS, { finished: [A] });
    state = run(state, 30_000, { finished: [A, B] });
    const view = viewPressure(state, TIMES, { lockBlocked: false });
    expect(view.rows[A.key]!.stage).toBe("lock");
    expect(view.rows[B.key]!.stage).toBe("dot");
    expect(view.lockList).toEqual([B.key, A.key]);
  });

  it("waits at the pulse while a dialog or question is open, and locks once it closes", () => {
    const state = run(INITIAL_PRESSURE, 12 * MINUTE_MS);
    const blocked = viewPressure(state, TIMES, { lockBlocked: true });
    expect(blocked.rows[A.key]!.stage).toBe("pulse");
    expect(blocked.lockList).toEqual([]);
    expect(viewPressure(state, TIMES, { lockBlocked: false }).lockList).toEqual([A.key]);
  });

  it("follows shortened stage times", () => {
    const fast = { tintMs: 2_000, pulseMs: 5_000, lockMs: 8_000, snoozeMs: 5_000 };
    const state = run(INITIAL_PRESSURE, 8_000);
    expect(viewPressure(state, fast, { lockBlocked: false }).rows[A.key]!.stage).toBe("lock");
  });
});
