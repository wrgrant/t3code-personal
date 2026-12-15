import { describe, expect, it } from "@effect/vitest";

import { createPauseSetting, PAUSE_KEY } from "./pauseSetting";

function setting(saved: unknown) {
  const store = new Map<string, unknown>([[PAUSE_KEY, saved]]);
  const applied: Array<number> = [];
  const pause = createPauseSetting({
    load: (key) => store.get(key),
    save: (key, value) => void store.set(key, value),
    apply: (ms) => void applied.push(ms),
  });
  return { pause, store, applied };
}

describe("the phone's pause before sending", () => {
  it("starts at 1.5 s and reads back what was saved, in range", () => {
    expect(setting(undefined).pause.read()).toBe(1_500);
    expect(setting(2_250).pause.read()).toBe(2_250);
    expect(setting(9_000).pause.read()).toBe(3_000);
  });

  it("saves a change and sends it to the live call, snapped to a quarter second", () => {
    const { pause, store, applied } = setting(1_500);
    expect(pause.set(760)).toBe(750);
    expect(store.get(PAUSE_KEY)).toBe(750);
    expect(applied).toEqual([750]);
    expect(pause.read()).toBe(750);
  });
});
