import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  INITIAL_PRESSURE,
  type PressureStage,
  type PressureState,
  type PressureView,
} from "./pressureMachine";

interface PressureStore {
  machine: PressureState;
  view: PressureView;
}

const EMPTY_VIEW: PressureView = { rows: {}, lockList: [] };

/**
 * The window's watch pressure: the machine `WatchPressure` ticks and the view rows read. The
 * clocks survive a reload, so a reload doesn't buy back the minutes.
 */
export const usePressureStore = create<PressureStore>()(
  persist((): PressureStore => ({ machine: INITIAL_PRESSURE, view: EMPTY_VIEW }), {
    name: "t3-personal:watch-pressure",
    storage: createJSONStorage(() => localStorage),
    partialize: (state) => ({
      machine: {
        ...state.machine,
        lastTickAt: null,
        wasActive: false,
      },
    }),
  }),
);

export function clearPressureView() {
  usePressureStore.setState((state) =>
    state.view === EMPTY_VIEW ? state : { ...state, view: EMPTY_VIEW },
  );
}

/** The row's stage, or null when it isn't under pressure. */
export function useRowPressureStage(threadKey: string): PressureStage | null {
  return usePressureStore((state) => state.view.rows[threadKey]?.stage ?? null);
}

/** The tint stage's rise, in hundredths, so a row re-renders about once a couple of seconds. */
export function useRowPressureTint(threadKey: string): number {
  return usePressureStore((state) => Math.round((state.view.rows[threadKey]?.tint ?? 0) * 100));
}
