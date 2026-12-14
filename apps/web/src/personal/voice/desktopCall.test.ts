import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  type CallAnywhereAction,
  type CallAnywhereHost,
  type CallAnywhereSnapshot,
  type CallPillState,
  type CallTrayIcon,
  createCallAnywhere,
  parseCallAnywhereSnapshot,
} from "@t3tools/shared/personal/callAnywhere";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { type CallAnywhereBridge, connectCallAnywhere } from "./desktopCall";
import { dismissCall, toggleMute, useVoiceCallStore } from "./voiceCallStore";

/** A fixed clock: the desktop draws the timer from `startedAt` and its host's `now`. */
const NOW = 1_700_000_000_000;

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

/**
 * The whole loop the desktop runs, without Electron: the window's store publishes through the
 * bridge (as structured-clone IPC would carry it), the menu bar and pill draw it, and their clicks
 * come back as actions on the same store.
 */
function desktopLoop() {
  const icons = new Map<string, CallTrayIcon>();
  const clicks = new Map<string, () => void>();
  const titles = new Map<string, string>();
  const order: string[] = [];
  let pill: {
    state: CallPillState | null;
    visible: boolean;
    act: (a: CallAnywhereAction) => void;
  } | null = null;
  let listener: ((action: CallAnywhereAction) => void) | null = null;
  const opened: string[] = [];
  const names: Record<CallTrayIcon, string> = {
    call: "timer",
    mic: "mute",
    micOff: "mute",
    hangUp: "end",
  };
  const host: CallAnywhereHost = {
    createTray: (icon) => {
      const name = names[icon];
      icons.set(name, icon);
      order.push(name);
      return {
        setIcon: (next) => void icons.set(name, next),
        setTitle: (title) => void titles.set(name, title),
        setToolTip: () => undefined,
        setMenu: () => undefined,
        onClick: (run) => void clicks.set(name, run),
        destroy: () => {
          icons.delete(name);
          order.splice(order.indexOf(name), 1);
        },
      };
    },
    createPill: (input) => {
      pill = { state: null, visible: false, act: input.onAction };
      const current = pill;
      return {
        show: (state) => Object.assign(current, { state, visible: true }),
        hide: () => void (current.visible = false),
        destroy: () => void (current.visible = false),
      };
    },
    // Main hands the action to the window over IPC.
    sendAction: (action) => listener?.(action),
    focusOwner: () => undefined,
    loadSettings: () => ({ pill: true, position: null }),
    saveSettings: () => undefined,
    now: () => NOW,
    every: () => () => undefined,
  };
  const desktop = createCallAnywhere(host);
  const published: CallAnywhereSnapshot[] = [];
  const bridge: CallAnywhereBridge = {
    publish: (snapshot) => {
      published.push(snapshot);
      desktop.update(parseCallAnywhereSnapshot(structuredClone(snapshot)));
    },
    onAction: (next) => {
      listener = next;
      return () => void (listener = null);
    },
  };
  const connection = connectCallAnywhere(bridge, {
    threadTitle: () => "Garage shelves",
    openThread: (ref) => void opened.push(ref.threadId),
  });
  return {
    connection,
    published,
    opened,
    menuBar: () => order.toReversed().map((name) => icons.get(name)),
    click: (name: "mute" | "end") => clicks.get(name)?.(),
    pill: () => pill,
    timer: () => titles.get("timer"),
  };
}

const goLive = () =>
  useVoiceCallStore.setState({
    phase: "live",
    threadRef,
    callId: "live_1",
    startedAt: NOW - 5_000,
  });

afterEach(() => dismissCall());

describe("desktop call controls", () => {
  it("show the window's call in the menu bar and pill, and clear when it ends", () => {
    const loop = desktopLoop();
    expect(loop.menuBar()).toEqual([]);
    goLive();
    expect(loop.menuBar()).toEqual(["call", "mic", "hangUp"]);
    expect(loop.timer()).toBe("0:05");
    expect(loop.pill()?.state).toMatchObject({ threadTitle: "Garage shelves", muted: false });

    useVoiceCallStore.setState({ phase: "ended", endReason: "idle" });
    expect(loop.menuBar()).toEqual([]);
    expect(loop.pill()?.visible).toBe(false);
    loop.connection.dispose();
  });

  it("mute in the window, the menu bar or the pill lands in all three at once", () => {
    const loop = desktopLoop();
    goLive();

    toggleMute(); // the window's call bar
    expect(useVoiceCallStore.getState().muted).toBe(true);
    expect(loop.menuBar()[1]).toBe("micOff");
    expect(loop.pill()?.state?.muted).toBe(true);

    loop.click("mute"); // the menu bar
    expect(useVoiceCallStore.getState().muted).toBe(false);
    expect(loop.menuBar()[1]).toBe("mic");
    expect(loop.pill()?.state?.muted).toBe(false);

    loop.pill()?.act("toggle-mute"); // the pill
    expect(useVoiceCallStore.getState().muted).toBe(true);
    expect(loop.menuBar()[1]).toBe("micOff");
    loop.connection.dispose();
  });

  it("end from the menu bar hangs up the window's call", () => {
    const loop = desktopLoop();
    goLive();
    loop.click("end");
    expect(useVoiceCallStore.getState().phase).toBe("ended");
    expect(loop.menuBar()).toEqual([]);
    loop.connection.dispose();
  });

  it("publishes held updates and the last line, once per change", () => {
    const loop = desktopLoop();
    goLive();
    const before = loop.published.length;
    useVoiceCallStore.setState({ heardAt: NOW }); // not shown on the desktop
    expect(loop.published.length).toBe(before);
    useVoiceCallStore.setState({
      held: 2,
      transcript: [{ at: 1, speaker: "you", text: "Is the build green?" }],
    });
    expect(loop.published.at(-1)).toMatchObject({
      held: 2,
      lastLine: { speaker: "you", text: "Is the build green?" },
    });
    loop.connection.dispose();
  });

  it("open thread takes the window to the call's thread", () => {
    const loop = desktopLoop();
    goLive();
    loop.pill()?.act("open-thread");
    expect(loop.opened).toEqual(["thread-1"]);
    loop.connection.dispose();
  });
});
