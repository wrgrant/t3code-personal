import { assert, describe, it } from "@effect/vitest";

import {
  ensurePersonalServer,
  personalAppBranding,
  personalUserDataDir,
  type ServerJobHost,
} from "./personalApp.ts";

// personal personalApp: the signed T3 Personal app brings up the fork server's launchd job on a
// cold Dock click, and keeps its Chromium profile apart from Nightly's.
const env = {
  T3_PERSONAL_SERVER_JOB: "local.example.server",
  T3_PERSONAL_SERVER_URL: "http://127.0.0.1:4773",
  T3_PERSONAL_SERVER_PLIST: "/Users/sample/Library/LaunchAgents/local.example.server.plist",
};

function fakeHost(input: {
  readonly healthyAfterCalls: number;
  readonly loaded?: boolean;
  readonly disabled?: boolean;
}) {
  const calls: string[][] = [];
  let healthChecks = 0;
  let clock = 0;
  const host: ServerJobHost = {
    uid: 501,
    healthy: async (url) => {
      calls.push(["health", url]);
      healthChecks += 1;
      return healthChecks > input.healthyAfterCalls;
    },
    launchctl: async (args) => {
      calls.push(["launchctl", ...args]);
      if (args[0] === "print-disabled") {
        return {
          code: 0,
          stdout: `disabled services = {\n\t"${env.T3_PERSONAL_SERVER_JOB}" => ${input.disabled ? "disabled" : "enabled"}\n}`,
        };
      }
      if (args[0] === "print") return { code: input.loaded === false ? 113 : 0, stdout: "" };
      return { code: 0, stdout: "" };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { host, calls };
}

describe("personal app server job", () => {
  it("does nothing outside the personal app", async () => {
    const { host, calls } = fakeHost({ healthyAfterCalls: 0 });
    assert.strictEqual(await ensurePersonalServer({}, host), "absent");
    assert.deepStrictEqual(calls, []);
  });

  it("leaves a healthy server alone", async () => {
    const { host, calls } = fakeHost({ healthyAfterCalls: 0 });
    assert.strictEqual(await ensurePersonalServer(env, host), "healthy");
    assert.deepStrictEqual(calls, [["health", "http://127.0.0.1:4773/.well-known/t3/environment"]]);
  });

  it("kickstarts a loaded job and waits for health", async () => {
    const { host, calls } = fakeHost({ healthyAfterCalls: 3 });
    assert.strictEqual(await ensurePersonalServer(env, host), "started");
    assert.deepInclude(calls, ["launchctl", "kickstart", "gui/501/local.example.server"]);
    assert.strictEqual(calls.filter((call) => call[0] === "health").length, 4);
  });

  it("bootstraps the job's plist when launchd has no such job", async () => {
    const { host, calls } = fakeHost({ healthyAfterCalls: 1, loaded: false });
    assert.strictEqual(await ensurePersonalServer(env, host), "started");
    assert.deepInclude(calls, ["launchctl", "bootstrap", "gui/501", env.T3_PERSONAL_SERVER_PLIST]);
    assert.notDeepInclude(calls, ["launchctl", "kickstart", "gui/501/local.example.server"]);
  });

  it("never starts a disabled job (a rollback handed the home back to Nightly)", async () => {
    const { host, calls } = fakeHost({ healthyAfterCalls: 99, disabled: true });
    assert.strictEqual(await ensurePersonalServer(env, host), "disabled");
    assert.isFalse(calls.some((call) => call[1] === "kickstart" || call[1] === "bootstrap"));
  });

  it("gives up after the timeout so the window still opens", async () => {
    const { host } = fakeHost({ healthyAfterCalls: 1_000_000 });
    assert.strictEqual(await ensurePersonalServer(env, host, 5_000), "timeout");
  });
});

describe("personal app user data", () => {
  it("uses the configured profile directory", () => {
    assert.strictEqual(
      personalUserDataDir({ T3_PERSONAL_USER_DATA_DIR: " /Users/sample/.t3-personal/electron " }),
      "/Users/sample/.t3-personal/electron",
    );
  });

  it("falls back to upstream's profile when unset or blank", () => {
    assert.isUndefined(personalUserDataDir({}));
    assert.isUndefined(personalUserDataDir({ T3_PERSONAL_USER_DATA_DIR: "  " }));
  });
});

describe("personalAppBranding", () => {
  const upstream = { baseName: "T3 Code", stageLabel: "Beta", displayName: "T3 Code (Beta)" };

  it("names the app after T3_PERSONAL_APP_NAME and keeps the stage label", () => {
    assert.deepStrictEqual(personalAppBranding({ T3_PERSONAL_APP_NAME: " Workbench " }, upstream), {
      baseName: "Workbench",
      stageLabel: "Beta",
      displayName: "Workbench",
    });
  });

  it("keeps upstream's branding when unset or blank", () => {
    assert.strictEqual(personalAppBranding({}, upstream), upstream);
    assert.strictEqual(personalAppBranding({ T3_PERSONAL_APP_NAME: " " }, upstream), upstream);
  });
});
