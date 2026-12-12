// Personal fork (README: quietChecks): with T3_PERSONAL_QUIET_CHECK=1 a fork check's app never
// activates and its windows never show in front of William; they still paint, so screenshots work.
import * as Electron from "electron";

interface QuietWindow {
  isDestroyed(): boolean;
  show(): void;
  showInactive(): void;
  focus(): void;
  moveTop(): void;
  setOpacity(opacity: number): void;
  setIgnoreMouseEvents(ignore: boolean): void;
}

export interface QuietCheckHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  readonly app: {
    setActivationPolicy(policy: "regular" | "accessory" | "prohibited"): void;
    focus(options?: { steal: boolean }): void;
    readonly commandLine: { appendSwitch(name: string): void };
    readonly dock?: { show(): Promise<void> } | undefined;
  };
  readonly onWindowCreated: (listener: (window: QuietWindow) => void) => void;
  readonly windowPrototype: QuietWindow;
}

export const isQuietCheck = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env.T3_PERSONAL_QUIET_CHECK === "1";

export function installQuietCheck(host: QuietCheckHost): boolean {
  if (!isQuietCheck(host.env)) return false;
  const { app, windowPrototype: prototype } = host;
  const setOpacity = prototype.setOpacity;
  // Transparent and click-through, so a window can be shown (and so paint) unseen.
  const conceal = (window: QuietWindow): void => {
    if (window.isDestroyed()) return;
    setOpacity.call(window, 0);
    window.setIgnoreMouseEvents(true);
  };
  // Prohibited: no Dock icon or menu bar, and macOS refuses to activate the app at all, so even
  // app.focus({ steal: true }) and a second-instance hand-over leave William's front app alone.
  if (host.platform === "darwin") {
    app.setActivationPolicy("prohibited");
    app.setActivationPolicy = () => {};
    if (app.dock) app.dock.show = () => Promise.resolve();
  }
  // A concealed window sits behind William's, and macOS reports it occluded. Chromium would then
  // mark the page hidden and pause its timers and polls, so the check's UI would stop updating.
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.focus = () => {};
  prototype.show = function (this: QuietWindow) {
    conceal(this);
    this.showInactive();
  };
  prototype.focus = () => {};
  prototype.moveTop = () => {};
  prototype.setOpacity = function (this: QuietWindow) {
    conceal(this);
  };
  host.onWindowCreated(conceal);
  return true;
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- runs at import, before any window or Effect runtime exists.
const { env, platform } = process;
/** True in a quiet check, so dev-only windows such as the detached DevTools stay closed. */
export const quietCheckActive = isQuietCheck(env);
// Unit tests mock electron, so a quiet check's env must not install into them.
if (quietCheckActive && !env.VITEST) {
  installQuietCheck({
    env,
    platform,
    app: Electron.app,
    windowPrototype: Electron.BaseWindow.prototype,
    onWindowCreated: (listener) =>
      Electron.app.on("browser-window-created", (_event, window) => listener(window)),
  });
}
