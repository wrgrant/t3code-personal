// Personal fork (README: callAnywhere): call controls outside the window, in the menu bar and a
// floating pill. Imported once by main.ts; installs when the app is ready. Electron wiring only:
// the behaviour is `createCallAnywhere` in @t3tools/shared/personal/callAnywhere.
// oxlint-disable effecttsgo/global-timers -- the menu bar clock ticks outside any Effect runtime.
import * as Electron from "electron";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a tiny settings file read and written outside any Effect runtime.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins the settings and preload paths outside any Effect runtime.
import * as NodePath from "node:path";

import {
  CALL_ANYWHERE_ACTION_CHANNEL,
  CALL_ANYWHERE_STATE_CHANNEL,
  CALL_PILL_ACTION_CHANNEL,
  CALL_PILL_STATE_CHANNEL,
} from "./channels.ts";
import {
  type CallAnywhereAction,
  type CallAnywhereHost,
  type CallAnywhereSettings,
  type CallMenuItem,
  type CallPill,
  type CallTrayIcon,
  type CallTrayItem,
  createCallAnywhere,
  DEFAULT_CALL_ANYWHERE_SETTINGS,
  isCallAnywhereAction,
  NO_CALL,
  parseCallAnywhereSnapshot,
  type PillPosition,
} from "@t3tools/shared/personal/callAnywhere";
import { CALL_PILL_HEIGHT, CALL_PILL_WIDTH, callPillDataUrl } from "./pillPage.ts";
import { CALL_TRAY_ICONS } from "./trayIcons.generated.ts";

const image = (icon: CallTrayIcon): Electron.NativeImage => {
  const result = Electron.nativeImage.createEmpty();
  for (const scaleFactor of [1, 2] as const)
    result.addRepresentation({
      scaleFactor,
      buffer: Buffer.from(CALL_TRAY_ICONS[icon][scaleFactor], "base64"),
    });
  // Black icons follow the menu bar's light or dark look; the red muted mic keeps its colour.
  result.setTemplateImage(icon !== "micOff");
  return result;
};

const menu = (items: ReadonlyArray<CallMenuItem>): Electron.Menu =>
  Electron.Menu.buildFromTemplate(
    items.map((item): Electron.MenuItemConstructorOptions => {
      switch (item.kind) {
        case "label":
          return { label: item.label, enabled: false };
        case "separator":
          return { type: "separator" };
        case "action":
          return { label: item.label, click: item.run };
        case "checkbox":
          return { label: item.label, type: "checkbox", checked: item.checked, click: item.run };
      }
    }),
  );

/**
 * Stable ids per item (by its first icon), so macOS and menu bar managers such as Thaw remember
 * each item's place; without one an item is known by its title, which the timer changes each second.
 */
const TRAY_GUIDS: Record<CallTrayIcon, string> = {
  call: "6f1c2b0e-3a4d-4e8f-9b1a-7c2d5e8f0a11",
  mic: "6f1c2b0e-3a4d-4e8f-9b1a-7c2d5e8f0a12",
  micOff: "6f1c2b0e-3a4d-4e8f-9b1a-7c2d5e8f0a12",
  hangUp: "6f1c2b0e-3a4d-4e8f-9b1a-7c2d5e8f0a13",
};

const tray = (icon: CallTrayIcon): CallTrayItem => {
  const item = new Electron.Tray(image(icon), TRAY_GUIDS[icon]);
  return {
    setIcon: (next) => item.setImage(image(next)),
    setTitle: (title) => item.setTitle(title, { fontType: "monospacedDigit" }),
    setToolTip: (tip) => item.setToolTip(tip),
    setMenu: (items) => item.setContextMenu(items === null ? null : menu(items)),
    onClick: (listener) => item.on("click", listener),
    destroy: () => item.destroy(),
  };
};

/** A saved spot that is no longer on any display (a monitor unplugged) falls back to the corner. */
const placement = (saved: PillPosition | null): PillPosition => {
  if (saved !== null) {
    const area = Electron.screen.getDisplayMatching({
      ...saved,
      width: CALL_PILL_WIDTH,
      height: CALL_PILL_HEIGHT,
    }).workArea;
    const inside =
      saved.x >= area.x - CALL_PILL_WIDTH / 2 &&
      saved.x <= area.x + area.width - CALL_PILL_WIDTH / 2 &&
      saved.y >= area.y &&
      saved.y <= area.y + area.height - CALL_PILL_HEIGHT;
    if (inside) return saved;
  }
  const area = Electron.screen.getPrimaryDisplay().workArea;
  return { x: area.x + area.width - CALL_PILL_WIDTH - 16, y: area.y + 12 };
};

const pill = (input: Parameters<CallAnywhereHost["createPill"]>[0]): CallPill => {
  const position = placement(input.position);
  const window = new Electron.BrowserWindow({
    ...position,
    width: CALL_PILL_WIDTH,
    height: CALL_PILL_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    alwaysOnTop: true,
    // A non-activating panel: clicking the pill never brings T3 forward or takes the keyboard.
    // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Electron wiring outside any Effect runtime.
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    focusable: false,
    acceptFirstMouse: true,
    webPreferences: {
      // tsdown keeps the entry's folders under dist-electron.
      preload: NodePath.join(__dirname, "personal", "callAnywhere", "callPillPreload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setAlwaysOnTop(true, "floating");
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  let latest: unknown = null;
  let loaded = false;
  void window.loadURL(callPillDataUrl()).then(() => {
    loaded = true;
    if (latest !== null) window.webContents.send(CALL_PILL_STATE_CHANNEL, latest);
  });
  window.on("moved", () => {
    const [x = 0, y = 0] = window.getPosition();
    input.onMoved({ x, y });
  });
  const onAction = (event: Electron.IpcMainEvent, action: unknown) => {
    if (event.sender === window.webContents && isCallAnywhereAction(action)) input.onAction(action);
  };
  Electron.ipcMain.on(CALL_PILL_ACTION_CHANNEL, onAction);
  return {
    show: (state) => {
      latest = state;
      if (window.isDestroyed()) return;
      if (loaded) window.webContents.send(CALL_PILL_STATE_CHANNEL, state);
      if (!window.isVisible()) window.showInactive();
    },
    hide: () => {
      if (!window.isDestroyed()) window.hide();
    },
    destroy: () => {
      Electron.ipcMain.removeListener(CALL_PILL_ACTION_CHANNEL, onAction);
      if (!window.isDestroyed()) window.destroy();
    },
  };
};

const settingsFile = () =>
  NodePath.join(Electron.app.getPath("userData"), "personal", "call-anywhere.json");

const loadSettings = (): CallAnywhereSettings => {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(settingsFile(), "utf8")) as Record<string, unknown>;
    const position = raw.position as Record<string, unknown> | null | undefined;
    return {
      pill: raw.pill === true,
      position:
        typeof position?.x === "number" && typeof position.y === "number"
          ? { x: position.x, y: position.y }
          : null,
    };
  } catch {
    return DEFAULT_CALL_ANYWHERE_SETTINGS;
  }
};

const saveSettings = (settings: CallAnywhereSettings) => {
  try {
    NodeFS.mkdirSync(NodePath.dirname(settingsFile()), { recursive: true });
    NodeFS.writeFileSync(settingsFile(), JSON.stringify(settings));
  } catch {
    // The pill still works this session; only its place and switch aren't remembered.
  }
};

function install() {
  let owner: Electron.WebContents | null = null;
  const host: CallAnywhereHost = {
    createTray: tray,
    createPill: pill,
    sendAction: (action: CallAnywhereAction) => {
      if (owner !== null && !owner.isDestroyed()) owner.send(CALL_ANYWHERE_ACTION_CHANNEL, action);
    },
    focusOwner: () => {
      const window = owner === null ? null : Electron.BrowserWindow.fromWebContents(owner);
      if (window === null || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      Electron.app.focus({ steal: true });
    },
    registerShortcut: (accelerator, onTrigger) => {
      try {
        if (!Electron.globalShortcut.register(accelerator, onTrigger)) return () => undefined;
      } catch {
        return () => undefined;
      }
      return () => {
        try {
          Electron.globalShortcut.unregister(accelerator);
        } catch {
          // App may already be shutting down.
        }
      };
    },
    loadSettings,
    saveSettings,
    now: Date.now,
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
  };
  const controller = createCallAnywhere(host);
  Electron.ipcMain.on(CALL_ANYWHERE_STATE_CHANNEL, (event, raw: unknown) => {
    const snapshot = parseCallAnywhereSnapshot(raw);
    // One window owns the call; another window's empty snapshot doesn't end it.
    if (owner !== null && owner !== event.sender && !owner.isDestroyed() && !snapshot.live) return;
    if (owner !== event.sender) {
      owner = event.sender;
      const gone = event.sender;
      gone.once("destroyed", () => {
        if (owner !== gone) return;
        owner = null;
        controller.update(NO_CALL);
      });
    }
    controller.update(snapshot);
  });
  Electron.app.on("will-quit", () => controller.dispose());
}

// Unit tests mock electron; they drive createCallAnywhere directly.
if (!process.env.VITEST) void Electron.app.whenReady().then(install);
