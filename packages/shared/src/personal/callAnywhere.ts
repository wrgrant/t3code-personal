/**
 * Call controls outside the window (README: callAnywhere). The web app's call store is the one
 * source of truth: it publishes a snapshot to the desktop's main process, which draws the menu bar
 * items and the pill from it and sends clicks back as actions. Nothing here holds call state.
 */

export const CALL_ANYWHERE_ACTIONS = [
  "toggle-mute",
  "send-and-mute",
  "hang-up",
  "open-thread",
] as const;
export type CallAnywhereAction = (typeof CALL_ANYWHERE_ACTIONS)[number];

/**
 * Global shortcut registered ONLY while a voice call is live: flushes/sends any buffered utterance
 * and mutes (or unmutes if already muted). Uses `Alt+Shift+M` (`⌥⇧M` on macOS) so it never
 * conflicts with T3's `Cmd+Shift+M` model picker or macOS's `Cmd+M` / `Cmd+Opt+M` minimize.
 */
export const CALL_SEND_MUTE_ACCELERATOR = "Alt+Shift+M";

export interface CallAnywhereLine {
  readonly speaker: "you" | "voice";
  readonly text: string;
}

export interface CallAnywhereSnapshot {
  /** A call is connected; the desktop controls show only then. */
  readonly live: boolean;
  readonly threadTitle: string;
  readonly startedAt: number | null;
  readonly muted: boolean;
  /** The last thing William said or the voice said. */
  readonly lastLine: CallAnywhereLine | null;
  /** Other agents' updates the call is holding while he talks. */
  readonly held: number;
}

export const NO_CALL: CallAnywhereSnapshot = {
  live: false,
  threadTitle: "",
  startedAt: null,
  muted: false,
  lastLine: null,
  held: 0,
};

/** The fields of a voice call's state the desktop controls read (web's `VoiceCallState`). */
export interface CallAnywhereSource {
  readonly phase: "idle" | "connecting" | "live" | "ended";
  readonly startedAt: number | null;
  readonly muted: boolean;
  readonly held?: number;
  readonly transcript: ReadonlyArray<{
    readonly speaker: "you" | "voice" | "call";
    readonly text: string;
  }>;
}

export function callAnywhereSnapshot(
  state: CallAnywhereSource,
  threadTitle: string,
): CallAnywhereSnapshot {
  if (state.phase !== "live") return NO_CALL;
  let lastLine: CallAnywhereLine | null = null;
  for (let index = state.transcript.length - 1; index >= 0; index -= 1) {
    const line = state.transcript[index];
    if (line === undefined || line.speaker === "call" || line.text.trim() === "") continue;
    lastLine = { speaker: line.speaker, text: line.text.trim() };
    break;
  }
  return {
    live: true,
    threadTitle,
    startedAt: state.startedAt,
    muted: state.muted,
    lastLine,
    held: state.held ?? 0,
  };
}

export function sameCallAnywhereSnapshot(a: CallAnywhereSnapshot, b: CallAnywhereSnapshot) {
  return (
    a.live === b.live &&
    a.threadTitle === b.threadTitle &&
    a.startedAt === b.startedAt &&
    a.muted === b.muted &&
    a.held === b.held &&
    a.lastLine?.speaker === b.lastLine?.speaker &&
    a.lastLine?.text === b.lastLine?.text
  );
}

/** Reads a snapshot that crossed IPC; anything malformed means no call. */
export function parseCallAnywhereSnapshot(value: unknown): CallAnywhereSnapshot {
  if (typeof value !== "object" || value === null) return NO_CALL;
  const raw = value as Record<string, unknown>;
  if (raw.live !== true) return NO_CALL;
  const line = raw.lastLine as Record<string, unknown> | null | undefined;
  const lastLine =
    typeof line === "object" &&
    line !== null &&
    (line.speaker === "you" || line.speaker === "voice") &&
    typeof line.text === "string"
      ? { speaker: line.speaker as CallAnywhereLine["speaker"], text: line.text }
      : null;
  return {
    live: true,
    threadTitle: typeof raw.threadTitle === "string" ? raw.threadTitle : "",
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : null,
    muted: raw.muted === true,
    lastLine,
    held: typeof raw.held === "number" && raw.held > 0 ? Math.floor(raw.held) : 0,
  };
}

export function isCallAnywhereAction(value: unknown): value is CallAnywhereAction {
  return (CALL_ANYWHERE_ACTIONS as ReadonlyArray<unknown>).includes(value);
}

/** Elapsed call time as m:ss, or h:mm:ss past an hour. */
export function callAnywhereElapsed(startedAt: number | null, now: number): string {
  const seconds = Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000));
  const s = String(seconds % 60).padStart(2, "0");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}:${s}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${s}`;
}

/** A menu line can't wrap, so long lines end in an ellipsis. */
export function clipLine(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

export function heldUpdatesLabel(held: number): string | null {
  if (held <= 0) return null;
  return held === 1 ? "1 update" : `${held} updates`;
}

/**
 * The menu bar items and the pill (README: callAnywhere), drawn from the snapshot the window's call
 * store publishes. Clicks go back to the window as actions and change nothing here: the next
 * snapshot does, so the window, menu bar and pill can't disagree. Electron sits behind `host`.
 */
export type CallTrayIcon = "call" | "mic" | "micOff" | "hangUp";

export type CallMenuItem =
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "separator" }
  | { readonly kind: "action"; readonly label: string; readonly run: () => void }
  | {
      readonly kind: "checkbox";
      readonly label: string;
      readonly checked: boolean;
      readonly run: () => void;
    };

export interface CallTrayItem {
  setIcon(icon: CallTrayIcon): void;
  setTitle(title: string): void;
  setToolTip(tip: string): void;
  /** A menu opens on click; without one, `onClick` runs. */
  setMenu(items: ReadonlyArray<CallMenuItem> | null): void;
  onClick(listener: () => void): void;
  destroy(): void;
}

/** What the pill draws; it runs its own timer from `startedAt`. */
export interface CallPillState {
  readonly threadTitle: string;
  readonly startedAt: number | null;
  readonly muted: boolean;
}

export interface CallPill {
  show(state: CallPillState): void;
  hide(): void;
  destroy(): void;
}

export interface PillPosition {
  readonly x: number;
  readonly y: number;
}

export interface CallAnywhereSettings {
  /** The floating pill; off until William turns it on from the menu. */
  readonly pill: boolean;
  readonly position: PillPosition | null;
}

export const DEFAULT_CALL_ANYWHERE_SETTINGS: CallAnywhereSettings = { pill: false, position: null };

export interface CallAnywhereHost {
  /** macOS puts a newer status item left of older ones, so they're made right to left. */
  createTray(icon: CallTrayIcon): CallTrayItem;
  createPill(input: {
    readonly position: PillPosition | null;
    readonly onMoved: (position: PillPosition) => void;
    readonly onAction: (action: CallAnywhereAction) => void;
  }): CallPill;
  /** Sends an action to the window that owns the call. */
  sendAction(action: CallAnywhereAction): void;
  /** Brings that window forward. */
  focusOwner(): void;
  /**
   * Registers a system-wide shortcut while a call is live and returns an unregister callback.
   * Optional so tests and platforms without global shortcuts can omit it.
   */
  registerShortcut?(accelerator: string, onTrigger: () => void): () => void;
  loadSettings(): CallAnywhereSettings;
  saveSettings(settings: CallAnywhereSettings): void;
  now(): number;
  every(ms: number, tick: () => void): () => void;
}

interface Trays {
  readonly timer: CallTrayItem;
  readonly mute: CallTrayItem;
  readonly end: CallTrayItem;
  readonly stopTick: () => void;
}

export interface CallAnywhere {
  update(snapshot: CallAnywhereSnapshot): void;
  dispose(): void;
}

export function createCallAnywhere(host: CallAnywhereHost): CallAnywhere {
  let snapshot: CallAnywhereSnapshot = NO_CALL;
  let settings = host.loadSettings();
  let trays: Trays | null = null;
  let pill: CallPill | null = null;
  let unregisterShortcut: (() => void) | null = null;

  const act = (action: CallAnywhereAction) => {
    if (!snapshot.live) return;
    if (action === "open-thread") host.focusOwner();
    host.sendAction(action);
  };

  const timerTitle = () => callAnywhereElapsed(snapshot.startedAt, host.now());

  const menu = (): ReadonlyArray<CallMenuItem> => {
    const items: CallMenuItem[] = [{ kind: "label", label: snapshot.threadTitle || "Call" }];
    if (snapshot.lastLine !== null)
      items.push({
        kind: "label",
        label: `${snapshot.lastLine.speaker === "you" ? "You" : "Voice"}: ${clipLine(snapshot.lastLine.text)}`,
      });
    const held = heldUpdatesLabel(snapshot.held);
    if (held !== null) items.push({ kind: "label", label: held });
    items.push(
      { kind: "separator" },
      { kind: "action", label: "Open Thread", run: () => act("open-thread") },
      {
        kind: "checkbox",
        label: "Floating Call Controls",
        checked: settings.pill,
        run: () => setPill(!settings.pill),
      },
    );
    return items;
  };

  const drawTrays = (current: Trays) => {
    current.timer.setTitle(timerTitle());
    current.timer.setToolTip(snapshot.threadTitle);
    current.timer.setMenu(menu());
    current.mute.setIcon(snapshot.muted ? "micOff" : "mic");
    current.mute.setToolTip(snapshot.muted ? "Unmute" : "Mute");
  };

  const openTrays = (): Trays => {
    const end = host.createTray("hangUp");
    end.setToolTip("End Call");
    end.onClick(() => act("hang-up"));
    const mute = host.createTray("mic");
    mute.onClick(() => act("toggle-mute"));
    const timer = host.createTray("call");
    const stopTick = host.every(1_000, () => trays?.timer.setTitle(timerTitle()));
    return { timer, mute, end, stopTick };
  };

  const closeTrays = () => {
    if (trays === null) return;
    trays.stopTick();
    trays.timer.destroy();
    trays.mute.destroy();
    trays.end.destroy();
    trays = null;
  };

  const pillState = (): CallPillState => ({
    threadTitle: snapshot.threadTitle,
    startedAt: snapshot.startedAt,
    muted: snapshot.muted,
  });

  const drawPill = () => {
    if (!snapshot.live || !settings.pill) {
      pill?.hide();
      return;
    }
    pill ??= host.createPill({
      position: settings.position,
      onMoved: (position) => {
        settings = { ...settings, position };
        host.saveSettings(settings);
      },
      onAction: act,
    });
    pill.show(pillState());
  };

  const setPill = (on: boolean) => {
    settings = { ...settings, pill: on };
    host.saveSettings(settings);
    if (trays !== null) trays.timer.setMenu(menu());
    drawPill();
  };

  const closeShortcut = () => {
    if (unregisterShortcut === null) return;
    unregisterShortcut();
    unregisterShortcut = null;
  };

  const openShortcut = () => {
    if (unregisterShortcut !== null || host.registerShortcut === undefined) return;
    unregisterShortcut = host.registerShortcut(CALL_SEND_MUTE_ACCELERATOR, () =>
      act("send-and-mute"),
    );
  };

  return {
    update(next) {
      snapshot = next;
      if (!next.live) {
        closeTrays();
        closeShortcut();
      } else {
        trays ??= openTrays();
        drawTrays(trays);
        openShortcut();
      }
      drawPill();
    },
    dispose() {
      snapshot = NO_CALL;
      closeTrays();
      closeShortcut();
      pill?.destroy();
      pill = null;
    },
  };
}
