/**
 * Watch pressure: a watched thread that finished and hasn't been opened gets louder the longer it
 * waits, counted only while this window is focused and visible. Pure, so the stages are tested
 * without a clock or a DOM; `WatchPressure.tsx` ticks it once a second.
 *
 * dot (0 to tint) -> tint (row wash rises) -> pulse (row breathes) -> lock (the app dims behind a card).
 */
export type PressureStage = "dot" | "tint" | "pulse" | "lock";

export interface PressureTimes {
  readonly tintMs: number;
  readonly pulseMs: number;
  readonly lockMs: number;
  readonly snoozeMs: number;
}

export const MINUTE_MS = 60_000;

export const DEFAULT_PRESSURE_TIMES: PressureTimes = {
  tintMs: 2 * MINUTE_MS,
  pulseMs: 5 * MINUTE_MS,
  lockMs: 8 * MINUTE_MS,
  snoozeMs: 5 * MINUTE_MS,
};

/** A watched thread whose latest run finished after its last visit. */
export interface FinishedWatch {
  readonly key: string;
  readonly finishedAt: string;
}

interface TrackedWatch {
  readonly finishedAt: string;
  /** Focused, visible time since this finish was first seen. */
  readonly elapsedMs: number;
}

export interface PressureState {
  readonly tracked: Readonly<Record<string, TrackedWatch>>;
  /** Focused, visible time in total: the clock a snooze counts against. */
  readonly activeMs: number;
  /** While `activeMs` is below this, no thread locks. */
  readonly lockHeldUntilMs: number | null;
  readonly lastTickAt: number | null;
  /** Whether the window was active since the last tick; only then does the gap count. */
  readonly wasActive: boolean;
}

export const INITIAL_PRESSURE: PressureState = {
  tracked: {},
  activeMs: 0,
  lockHeldUntilMs: null,
  lastTickAt: null,
  wasActive: false,
};

export interface PressureTick {
  readonly now: number;
  /** The window is focused and the document visible. */
  readonly active: boolean;
  readonly finished: ReadonlyArray<FinishedWatch>;
  /** The thread on screen: it doesn't escalate, and opening it clears its pressure. */
  readonly openKey: string | null;
}

/** A gap longer than this (a sleeping laptop, a throttled timer) counts as this much. */
const MAX_STEP_MS = 5_000;

export function advancePressure(state: PressureState, tick: PressureTick): PressureState {
  const gap = state.lastTickAt === null ? 0 : tick.now - state.lastTickAt;
  const step = state.wasActive ? Math.min(Math.max(gap, 0), MAX_STEP_MS) : 0;
  const tracked: Record<string, TrackedWatch> = {};
  for (const watch of tick.finished) {
    if (watch.key === tick.openKey) continue;
    const previous = state.tracked[watch.key];
    tracked[watch.key] =
      previous?.finishedAt === watch.finishedAt
        ? { finishedAt: watch.finishedAt, elapsedMs: previous.elapsedMs + step }
        : { finishedAt: watch.finishedAt, elapsedMs: 0 };
  }
  const activeMs = state.activeMs + step;
  const held = state.lockHeldUntilMs !== null && activeMs < state.lockHeldUntilMs;
  return {
    tracked,
    activeMs,
    lockHeldUntilMs: held ? state.lockHeldUntilMs : null,
    lastTickAt: tick.now,
    wasActive: tick.active,
  };
}

/** Holds every lock for `snoozeMs` of active time; the rows keep pulsing meanwhile. */
export function snoozePressure(state: PressureState, times: PressureTimes): PressureState {
  return { ...state, lockHeldUntilMs: state.activeMs + times.snoozeMs };
}

export interface RowPressure {
  readonly stage: PressureStage;
  /** How far the wash has risen through the tint stage, 0 to 1; 1 from the pulse on. */
  readonly tint: number;
}

export interface PressureView {
  readonly rows: Readonly<Record<string, RowPressure>>;
  /** While any thread is locked: every finished watched thread, oldest finish first. */
  readonly lockList: ReadonlyArray<string>;
}

function stageFor(elapsedMs: number, times: PressureTimes): PressureStage {
  if (elapsedMs >= times.lockMs) return "lock";
  if (elapsedMs >= times.pulseMs) return "pulse";
  if (elapsedMs >= times.tintMs) return "tint";
  return "dot";
}

/**
 * Each tracked row's stage. `lockBlocked` (a dialog or a question open in the thread on screen,
 * or William already in a watched thread) keeps a lock at the pulse until it clears.
 */
export function viewPressure(
  state: PressureState,
  times: PressureTimes,
  options: { readonly lockBlocked: boolean },
): PressureView {
  const held = state.lockHeldUntilMs !== null && state.activeMs < state.lockHeldUntilMs;
  const rows: Record<string, RowPressure> = {};
  let anyLocked = false;
  for (const [key, watch] of Object.entries(state.tracked)) {
    let stage = stageFor(watch.elapsedMs, times);
    if (stage === "lock" && (held || options.lockBlocked)) stage = "pulse";
    if (stage === "lock") anyLocked = true;
    const span = Math.max(times.pulseMs - times.tintMs, 1);
    const tint = Math.min(Math.max((watch.elapsedMs - times.tintMs) / span, 0), 1);
    rows[key] = { stage, tint };
  }
  const lockList = anyLocked
    ? Object.entries(state.tracked)
        .toSorted(([, a], [, b]) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt))
        .map(([key]) => key)
    : [];
  return { rows, lockList };
}
