import { clampPause } from "@t3tools/shared/personal/voiceCall";

/**
 * The phone's pause before sending: saved on the phone, sent with each call's start, and changed
 * mid-call through the shared controller. Kept free of React Native so it tests on its own.
 */
export const PAUSE_KEY = "t3personal.voiceCallPauseMs";

export interface PauseSetting {
  readonly read: () => number;
  /** Saves the pause and applies it to a live call from the next turn; returns what was saved. */
  readonly set: (ms: number) => number;
}

export function createPauseSetting(deps: {
  readonly load: (key: string) => unknown;
  readonly save: (key: string, value: number) => void;
  readonly apply: (ms: number) => void;
}): PauseSetting {
  return {
    read: () => clampPause(deps.load(PAUSE_KEY)),
    set: (ms) => {
      const pause = clampPause(ms);
      deps.save(PAUSE_KEY, pause);
      deps.apply(pause);
      return pause;
    },
  };
}
