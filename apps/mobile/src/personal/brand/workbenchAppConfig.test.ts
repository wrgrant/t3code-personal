import { WORKBENCH_NAME } from "@t3tools/shared/personal/workbenchBrand";
import { describe, expect, it } from "vite-plus/test";

import { withWorkbenchVariant, workbenchInfoPlist } from "./workbenchAppConfig";

// personal workbenchBrand: the phone build ships under the fork's own name and icon.
const upstream = {
  appName: "T3 Code",
  scheme: "t3code",
  assets: { appIcon: "../../assets/prod/a.png", iosIcon: "../../assets/prod/app-icon.icon" },
};

describe("withWorkbenchVariant", () => {
  it("names the app Workbench and uses the fork's icon with T3CODE_WORKBENCH=1", () => {
    const variant = withWorkbenchVariant(upstream, { T3CODE_WORKBENCH: "1" });
    expect(variant.appName).toBe(WORKBENCH_NAME);
    expect(variant.scheme).toBe("t3code");
    expect(variant.assets.iosIcon).toBe("../../assets/personal/workbench/icon-ios-1024.png");
    expect(variant.assets.appIcon).toBe(variant.assets.iosIcon);
  });

  it("leaves upstream's variant and Info.plist alone otherwise", () => {
    expect(withWorkbenchVariant(upstream, {})).toBe(upstream);
    expect(workbenchInfoPlist({})).toEqual({});
  });

  it("names the app in the permission prompts", () => {
    const plist = workbenchInfoPlist({ T3CODE_WORKBENCH: "1" });
    expect(plist.NSLocalNetworkUsageDescription).toContain(WORKBENCH_NAME);
    expect(Object.values(plist).join(" ")).not.toContain("T3");
  });
});
