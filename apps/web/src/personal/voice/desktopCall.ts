import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  type CallAnywhereAction,
  type CallAnywhereSnapshot,
  callAnywhereSnapshot,
  NO_CALL,
  sameCallAnywhereSnapshot,
} from "@t3tools/shared/personal/callAnywhere";

import { hangUp, sendAndMute, toggleMute, useVoiceCallStore } from "./voiceCallStore";

/**
 * The web side of the desktop's call controls (README: callAnywhere): the menu bar items and the
 * pill draw only what this module publishes from the call store, and their clicks come back here
 * as the same `toggleMute` and `hangUp` the in-window call bar calls, so every surface reads one
 * state and can't drift.
 */
export interface CallAnywhereBridge {
  readonly publish: (snapshot: CallAnywhereSnapshot) => void;
  readonly onAction: (listener: (action: CallAnywhereAction) => void) => () => void;
}

declare global {
  interface Window {
    /** Set by the desktop preload (apps/desktop/src/personal/callAnywhere/preload.ts). */
    readonly personalCallAnywhere?: CallAnywhereBridge;
  }
}

export interface CallAnywhereConnection {
  /** Publishes again, for a change outside the store such as the thread's title. */
  readonly refresh: () => void;
  readonly dispose: () => void;
}

export function connectCallAnywhere(
  bridge: CallAnywhereBridge,
  deps: {
    readonly threadTitle: () => string;
    readonly openThread: (threadRef: ScopedThreadRef) => void;
  },
): CallAnywhereConnection {
  let last: CallAnywhereSnapshot | null = null;
  const publish = () => {
    const next = callAnywhereSnapshot(useVoiceCallStore.getState(), deps.threadTitle());
    if (last !== null && sameCallAnywhereSnapshot(last, next)) return;
    last = next;
    bridge.publish(next);
  };
  const unsubscribe = useVoiceCallStore.subscribe(publish);
  const stopActions = bridge.onAction((action) => {
    const state = useVoiceCallStore.getState();
    if (state.phase !== "live") return;
    if (action === "toggle-mute") toggleMute();
    else if (action === "send-and-mute") void sendAndMute();
    else if (action === "hang-up") void hangUp();
    else if (state.threadRef !== null) deps.openThread(state.threadRef);
  });
  publish();
  return {
    refresh: publish,
    dispose: () => {
      unsubscribe();
      stopActions();
      bridge.publish(NO_CALL);
    },
  };
}
