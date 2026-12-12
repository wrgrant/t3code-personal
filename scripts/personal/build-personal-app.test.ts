import { assert, describe, it } from "@effect/vitest";

import { parseArgs, personalInfoPlist, teamIdOf } from "./build-personal-app.ts";
import { desktopBuildIdentityOverride } from "./desktop-build-identity.ts";

describe("personal app build", () => {
  it("adds the launch environment and keeps upstream's", () => {
    const info = personalInfoPlist(
      { CFBundleIdentifier: "local.example.app", LSEnvironment: { MallocNanoZone: "0" } },
      { env: { T3CODE_HOME: "/Users/sample/.t3-sample" } },
      "abc123",
    );
    assert.deepStrictEqual(info, {
      CFBundleIdentifier: "local.example.app",
      LSEnvironment: { MallocNanoZone: "0", T3CODE_HOME: "/Users/sample/.t3-sample" },
      T3PersonalCommit: "abc123",
    });
  });

  it("reads the team from a Developer ID identity", () => {
    assert.strictEqual(
      teamIdOf("Developer ID Application: Sample Maker (AB12CD34EF)"),
      "AB12CD34EF",
    );
    assert.isUndefined(teamIdOf("Sample Maker"));
  });

  it("parses repeated --env flags", () => {
    const options = parseArgs(["--out-dir", "/tmp/out", "--env", "A=1", "--env", "B=x=y"]);
    assert.deepStrictEqual(options.env, { A: "1", B: "x=y" });
    assert.strictEqual(options.bundleId, "local.t3-personal.app");
  });

  it("overrides the desktop build identity only when asked", () => {
    assert.deepStrictEqual(desktopBuildIdentityOverride({}), {});
    assert.deepStrictEqual(
      desktopBuildIdentityOverride({
        T3CODE_DESKTOP_APP_ID: "local.example.app",
        T3CODE_DESKTOP_PRODUCT_NAME: "Sample",
      }),
      { appId: "local.example.app", productName: "Sample" },
    );
  });
});
