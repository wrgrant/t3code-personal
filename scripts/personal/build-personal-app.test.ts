import { assert, describe, it } from "@effect/vitest";

import { WORKBENCH_ATTRIBUTION } from "../../packages/shared/src/personal/workbenchBrand.ts";
import { parseArgs, personalInfoPlist, teamIdOf } from "./build-personal-app.ts";
import { desktopBuildIdentityOverride } from "./desktop-build-identity.ts";

describe("personal app build", () => {
  it("adds the launch environment, the app's name and the attribution, and keeps upstream's", () => {
    const info = personalInfoPlist(
      { CFBundleIdentifier: "local.example.app", LSEnvironment: { MallocNanoZone: "0" } },
      { env: { T3CODE_HOME: "/Users/sample/.t3-sample" }, name: "Sample Bench" },
      "abc123",
    );
    assert.deepStrictEqual(info, {
      CFBundleIdentifier: "local.example.app",
      CFBundleDisplayName: "Sample Bench",
      NSHumanReadableCopyright: WORKBENCH_ATTRIBUTION,
      LSEnvironment: {
        MallocNanoZone: "0",
        T3_PERSONAL_APP_NAME: "Sample Bench",
        T3CODE_HOME: "/Users/sample/.t3-sample",
      },
      T3PersonalCommit: "abc123",
    });
    assert.match(WORKBENCH_ATTRIBUTION, /unofficial fork based on the T3 Code source code/u);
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
    assert.strictEqual(options.name, "Workbench");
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
