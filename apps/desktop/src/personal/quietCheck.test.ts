import { assert, describe, it } from "@effect/vitest";

import { installQuietCheck, isQuietCheck } from "./quietCheck.ts";

class FakeWindow {
  calls: Array<string> = [];
  opacity = 1;
  isDestroyed() {
    return false;
  }
  show() {
    this.calls.push("show");
  }
  showInactive() {
    this.calls.push("showInactive");
  }
  focus() {
    this.calls.push("focus");
  }
  moveTop() {
    this.calls.push("moveTop");
  }
  setOpacity(value: number) {
    this.opacity = value;
  }
  setIgnoreMouseEvents(value: boolean) {
    this.calls.push(`ignoreMouse:${value}`);
  }
}

const makeHost = (env: Record<string, string>) => {
  class Window extends FakeWindow {}
  const app = {
    policy: "regular",
    focused: 0,
    created: [] as Array<(window: FakeWindow) => void>,
    switches: [] as Array<string>,
    commandLine: {
      appendSwitch(name: string) {
        app.switches.push(name);
      },
    },
    setActivationPolicy(policy: string) {
      app.policy = policy;
    },
    focus() {
      app.focused += 1;
    },
    dock: {
      show() {
        app.policy = "regular";
        return Promise.resolve();
      },
    },
  };
  const host = {
    env,
    platform: "darwin",
    app,
    windowPrototype: Window.prototype,
    onWindowCreated: (listener: (window: FakeWindow) => void) => app.created.push(listener),
  };
  return { app, Window, host };
};

// personal quietChecks: a check run never activates the app or shows a window in front.
describe("quiet check mode", () => {
  it("does nothing without T3_PERSONAL_QUIET_CHECK", () => {
    const { app, Window, host } = makeHost({});
    assert.isFalse(installQuietCheck(host));
    const window = new Window();
    window.show();
    assert.deepStrictEqual(window.calls, ["show"]);
    assert.strictEqual(app.policy, "regular");
    assert.deepStrictEqual(app.switches, []);
  });

  it("never activates and shows every window transparent and inactive", async () => {
    const { app, Window, host } = makeHost({ T3_PERSONAL_QUIET_CHECK: "1" });
    assert.isTrue(installQuietCheck(host));
    assert.strictEqual(app.policy, "prohibited");
    // Hidden behind William's windows, the page still counts as visible and keeps polling.
    assert.include(app.switches, "disable-backgrounding-occluded-windows");

    app.setActivationPolicy("regular");
    await app.dock.show();
    app.focus();
    assert.strictEqual(app.policy, "prohibited");
    assert.strictEqual(app.focused, 0);

    const window = new Window();
    for (const listener of app.created) listener(window);
    window.show();
    window.focus();
    window.moveTop();
    window.setOpacity(1);
    assert.strictEqual(window.opacity, 0);
    assert.notInclude(window.calls, "show");
    assert.notInclude(window.calls, "focus");
    assert.notInclude(window.calls, "moveTop");
    assert.include(window.calls, "showInactive");
    assert.include(window.calls, "ignoreMouse:true");
  });

  it("reports a quiet check only for T3_PERSONAL_QUIET_CHECK=1, so dev DevTools stay closed", () => {
    assert.isTrue(isQuietCheck({ T3_PERSONAL_QUIET_CHECK: "1" }));
    assert.isFalse(isQuietCheck({}));
    assert.isFalse(isQuietCheck({ T3_PERSONAL_QUIET_CHECK: "0" }));
  });
});
