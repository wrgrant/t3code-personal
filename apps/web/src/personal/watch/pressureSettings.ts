import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { MINUTE_MS, type PressureTimes } from "./pressureMachine";

/**
 * Watch pressure's settings, kept per browser like the other personal settings until the Personal
 * settings page takes them. Stage times are minutes after the finish (of focused, visible time).
 */
export interface PressureSettings {
  enabled: boolean;
  tintMinutes: number;
  pulseMinutes: number;
  lockMinutes: number;
  snoozeMinutes: number;
}

export const DEFAULT_PRESSURE_SETTINGS: PressureSettings = {
  enabled: true,
  tintMinutes: 2,
  pulseMinutes: 5,
  lockMinutes: 8,
  snoozeMinutes: 5,
};

export const usePressureSettings = create<PressureSettings>()(
  persist((): PressureSettings => DEFAULT_PRESSURE_SETTINGS, {
    name: "t3-personal:watch-pressure-settings",
    storage: createJSONStorage(() => localStorage),
  }),
);

export function pressureTimes(settings: PressureSettings): PressureTimes {
  return {
    tintMs: settings.tintMinutes * MINUTE_MS,
    pulseMs: settings.pulseMinutes * MINUTE_MS,
    lockMs: settings.lockMinutes * MINUTE_MS,
    snoozeMs: settings.snoozeMinutes * MINUTE_MS,
  };
}

/** Turns watch pressure on or off and returns whether it is now on. */
export function toggleWatchPressure(): boolean {
  const enabled = !usePressureSettings.getState().enabled;
  usePressureSettings.setState({ enabled });
  return enabled;
}
