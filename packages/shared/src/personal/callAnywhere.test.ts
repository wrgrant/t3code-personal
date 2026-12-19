import { describe, expect, it } from "vite-plus/test";

import {
  CALL_SEND_MUTE_ACCELERATOR,
  type CallAnywhereAction,
  type CallAnywhereHost,
  type CallAnywhereSettings,
  type CallAnywhereSnapshot,
  type CallMenuItem,
  type CallPillState,
  type CallTrayIcon,
  callAnywhereElapsed,
  callAnywhereSnapshot,
  createCallAnywhere,
  DEFAULT_CALL_ANYWHERE_SETTINGS,
  NO_CALL,
  parseCallAnywhereSnapshot,
  type PillPosition,
} from "./callAnywhere.ts";

/** A menu bar and pill on paper: what each item and the pill show, and a way to click them. */
function fakeDesktop(initial: CallAnywhereSettings = DEFAULT_CALL_ANYWHERE_SETTINGS) {
  const trays: Array<{
    icon: CallTrayIcon;
    title: string;
    tip: string;
    menu: ReadonlyArray<CallMenuItem> | null;
    click: (() => void) | null;
    destroyed: boolean;
  }> = [];
  const actions: CallAnywhereAction[] = [];
  const pill = {
    created: 0,
    visible: false,
    state: null as CallPillState | null,
    position: null as PillPosition | null,
    move: (_position: PillPosition) => {},
    act: (_action: CallAnywhereAction) => {},
  };
  let settings = initial;
  let now = 1_000_000;
  const ticks = new Set<() => void>();
  let focused = 0;
  const host: CallAnywhereHost = {
    createTray: (icon) => {
      const tray = {
        icon,
        title: "",
        tip: "",
        menu: null,
        click: null,
        destroyed: false,
      } as (typeof trays)[number];
      trays.push(tray);
      return {
        setIcon: (next) => void (tray.icon = next),
        setTitle: (title) => void (tray.title = title),
        setToolTip: (tip) => void (tray.tip = tip),
        setMenu: (menu) => void (tray.menu = menu),
        onClick: (listener) => void (tray.click = listener),
        destroy: () => void (tray.destroyed = true),
      };
    },
    createPill: (input) => {
      pill.created += 1;
      pill.position = input.position;
      pill.move = input.onMoved;
      pill.act = input.onAction;
      return {
        show: (state) => {
          pill.visible = true;
          pill.state = state;
        },
        hide: () => void (pill.visible = false),
        destroy: () => void (pill.visible = false),
      };
    },
    sendAction: (action) => void actions.push(action),
    focusOwner: () => void (focused += 1),
    loadSettings: () => settings,
    saveSettings: (next) => void (settings = next),
    now: () => now,
    every: (_ms, tick) => {
      ticks.add(tick);
      return () => ticks.delete(tick);
    },
  };
  const live = () => trays.filter((tray) => !tray.destroyed);
  return {
    host,
    actions,
    pill,
    settings: () => settings,
    focused: () => focused,
    /** The live items left to right, as macOS lays them out (newest leftmost). */
    menuBar: () => live().toReversed(),
    advance: (ms: number) => {
      now += ms;
      for (const tick of ticks) tick();
    },
    now: () => now,
  };
}

const liveCall = (over: Partial<CallAnywhereSnapshot> = {}): CallAnywhereSnapshot => ({
  live: true,
  threadTitle: "Garage shelves",
  startedAt: 1_000_000 - 65_000,
  muted: false,
  lastLine: { speaker: "voice", text: "On it." },
  held: 0,
  ...over,
});

const labels = (menu: ReadonlyArray<CallMenuItem> | null) =>
  (menu ?? []).map((item) => (item.kind === "separator" ? "—" : item.label));

const click = (menu: ReadonlyArray<CallMenuItem> | null, label: string) => {
  const item = (menu ?? []).find((entry) => entry.kind !== "separator" && entry.label === label);
  if (item === undefined || (item.kind !== "action" && item.kind !== "checkbox"))
    throw new Error(`no ${label}`);
  item.run();
};

describe("callAnywhereSnapshot", () => {
  const state = {
    phase: "live" as const,
    startedAt: 5,
    muted: true,
    held: 2,
    transcript: [
      { at: 1, speaker: "you" as const, text: "Check the build" },
      { at: 2, speaker: "voice" as const, text: " Checking now. " },
      { at: 3, speaker: "call" as const, text: "Sent to the thread" },
    ],
  };

  it("carries the last spoken line, mute and held updates of a live call", () => {
    expect(callAnywhereSnapshot(state, "Builds")).toEqual({
      live: true,
      threadTitle: "Builds",
      startedAt: 5,
      muted: true,
      lastLine: { speaker: "voice", text: "Checking now." },
      held: 2,
    });
  });

  it("is no call unless the call is connected", () => {
    for (const phase of ["idle", "connecting", "ended"] as const)
      expect(callAnywhereSnapshot({ ...state, phase }, "Builds")).toBe(NO_CALL);
  });

  it("survives IPC and refuses anything malformed", () => {
    const snapshot = callAnywhereSnapshot(state, "Builds");
    expect(parseCallAnywhereSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    expect(parseCallAnywhereSnapshot(null)).toBe(NO_CALL);
    expect(parseCallAnywhereSnapshot({ live: "yes" })).toBe(NO_CALL);
    expect(parseCallAnywhereSnapshot({ live: true, held: -3, lastLine: { speaker: "x" } })).toEqual(
      { ...NO_CALL, live: true },
    );
  });

  it("formats the timer like the call bar, with hours past sixty minutes", () => {
    expect(callAnywhereElapsed(0, 65_000)).toBe("1:05");
    expect(callAnywhereElapsed(0, 3_725_000)).toBe("1:02:05");
    expect(callAnywhereElapsed(null, 10)).toBe("0:00");
  });
});

describe("createCallAnywhere", () => {
  it("shows timer, mute and end in the menu bar only while a call is live", () => {
    const desktop = fakeDesktop();
    const controls = createCallAnywhere(desktop.host);
    controls.update(NO_CALL);
    expect(desktop.menuBar()).toEqual([]);

    controls.update(liveCall());
    expect(desktop.menuBar().map((tray) => tray.icon)).toEqual(["call", "mic", "hangUp"]);
    const [timer, mute, end] = desktop.menuBar();
    expect(timer?.title).toBe("1:05");
    expect(mute?.tip).toBe("Mute");
    expect(end?.tip).toBe("End Call");
    // Mute and end are one click each; only the timer opens a menu.
    expect(mute?.menu).toBeNull();
    expect(end?.menu).toBeNull();

    desktop.advance(2_000);
    expect(timer?.title).toBe("1:07");

    controls.update(NO_CALL);
    expect(desktop.menuBar()).toEqual([]);
  });

  it("sends one-click mute and end to the window and waits for its state", () => {
    const desktop = fakeDesktop();
    const controls = createCallAnywhere(desktop.host);
    controls.update(liveCall());
    const [, mute, end] = desktop.menuBar();
    mute?.click?.();
    end?.click?.();
    expect(desktop.actions).toEqual(["toggle-mute", "hang-up"]);
    // Nothing changes until the window's store says so.
    expect(mute?.icon).toBe("mic");
    controls.update(liveCall({ muted: true }));
    expect(mute?.icon).toBe("micOff");
    expect(mute?.tip).toBe("Unmute");
  });

  it("lists the thread, the last line and held updates on the timer's menu", () => {
    const desktop = fakeDesktop();
    const controls = createCallAnywhere(desktop.host);
    controls.update(liveCall({ held: 2, lastLine: { speaker: "you", text: "x".repeat(80) } }));
    const timer = desktop.menuBar()[0];
    expect(labels(timer?.menu ?? null)).toEqual([
      "Garage shelves",
      `You: ${"x".repeat(59)}…`,
      "2 updates",
      "—",
      "Open Thread",
      "Floating Call Controls",
    ]);
    click(timer?.menu ?? null, "Open Thread");
    expect(desktop.focused()).toBe(1);
    expect(desktop.actions).toEqual(["open-thread"]);
  });

  it("leaves the pause before sending to Settings", () => {
    const desktop = fakeDesktop();
    const controls = createCallAnywhere(desktop.host);
    controls.update(liveCall());
    const timer = desktop.menuBar()[0];
    expect(labels(timer?.menu ?? null)).not.toContain("Longer Pause");
    expect(labels(timer?.menu ?? null).some((label) => /pause/i.test(label))).toBe(false);
  });

  it("keeps the pill off by default, toggles it from the menu and remembers where it was dragged", () => {
    const desktop = fakeDesktop();
    const controls = createCallAnywhere(desktop.host);
    controls.update(liveCall());
    expect(desktop.pill.created).toBe(0);

    click(desktop.menuBar()[0]?.menu ?? null, "Floating Call Controls");
    expect(desktop.settings().pill).toBe(true);
    expect(desktop.pill.visible).toBe(true);
    expect(desktop.pill.state).toEqual({
      threadTitle: "Garage shelves",
      startedAt: 1_000_000 - 65_000,
      muted: false,
    });
    const menuItem = desktop.menuBar()[0]?.menu?.at(-1);
    expect(menuItem?.kind === "checkbox" && menuItem.checked).toBe(true);

    desktop.pill.move({ x: 40, y: 60 });
    expect(desktop.settings().position).toEqual({ x: 40, y: 60 });

    // The pill's buttons are the same actions as the menu bar's.
    desktop.pill.act("toggle-mute");
    expect(desktop.actions).toEqual(["toggle-mute"]);
    controls.update(liveCall({ muted: true }));
    expect(desktop.pill.state?.muted).toBe(true);

    controls.update(NO_CALL);
    expect(desktop.pill.visible).toBe(false);
  });

  it("opens the pill where it was left on the next call", () => {
    const desktop = fakeDesktop({ pill: true, position: { x: 10, y: 20 } });
    createCallAnywhere(desktop.host).update(liveCall());
    expect(desktop.pill.visible).toBe(true);
    expect(desktop.pill.position).toEqual({ x: 10, y: 20 });
  });

  it("ignores clicks once the call is over", () => {
    const desktop = fakeDesktop({ pill: true, position: null });
    const controls = createCallAnywhere(desktop.host);
    controls.update(liveCall());
    controls.update(NO_CALL);
    desktop.pill.act("hang-up");
    expect(desktop.actions).toEqual([]);
  });

  it("registers the global Send & Mute shortcut only while a call is live", () => {
    const desktop = fakeDesktop();
    const active = new Map<string, () => void>();
    const registered: string[] = [];
    const unregistered: string[] = [];
    const controls = createCallAnywhere({
      ...desktop.host,
      registerShortcut: (accelerator, onTrigger) => {
        registered.push(accelerator);
        active.set(accelerator, onTrigger);
        return () => {
          unregistered.push(accelerator);
          active.delete(accelerator);
        };
      },
    });

    // Idle: never steals keys.
    expect(registered).toEqual([]);
    expect(active.size).toBe(0);

    // Call goes live: registers once, triggers send-and-mute.
    controls.update(liveCall());
    controls.update(liveCall({ muted: true }));
    expect(registered).toEqual([CALL_SEND_MUTE_ACCELERATOR]);
    active.get(CALL_SEND_MUTE_ACCELERATOR)?.();
    expect(desktop.actions).toEqual(["send-and-mute"]);

    // Call ends: unregisters immediately.
    controls.update(NO_CALL);
    expect(unregistered).toEqual([CALL_SEND_MUTE_ACCELERATOR]);
    expect(active.size).toBe(0);
  });
});
