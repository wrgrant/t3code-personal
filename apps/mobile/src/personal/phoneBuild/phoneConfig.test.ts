import type { ExpoConfig } from "expo/config";
import { describe, expect, it } from "vite-plus/test";

import { PERSONAL_UPDATES_CERTIFICATE, withPersonalPhone } from "./phoneConfig";

const upstream: ExpoConfig = {
  name: "T3 Code",
  slug: "t3-code",
  updates: { enabled: true, url: "https://u.expo.dev/project", checkAutomatically: "ON_LOAD" },
  ios: { infoPlist: { UIBackgroundModes: ["audio"], ITSAppUsesNonExemptEncryption: false } },
};
const URL = "https://tunnel.example/api/personal/updates/manifest";

describe("fork phone builds", () => {
  it("leave upstream builds alone", () => {
    expect(withPersonalPhone(upstream, {})).toBe(upstream);
  });

  it("take signed updates from the fork server, never EAS", () => {
    const config = withPersonalPhone(upstream, {
      T3CODE_IOS_PERSONAL_TEAM: "1",
      T3_PERSONAL_UPDATES_URL: URL,
    });
    expect(config.updates).toMatchObject({
      enabled: true,
      url: URL,
      codeSigningCertificate: PERSONAL_UPDATES_CERTIFICATE,
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
    });
  });

  it("turn updates off without a URL or when asked", () => {
    expect(withPersonalPhone(upstream, { T3CODE_IOS_PERSONAL_TEAM: "1" }).updates?.enabled).toBe(
      false,
    );
    const off = withPersonalPhone(upstream, {
      T3CODE_IOS_PERSONAL_TEAM: "1",
      T3_PERSONAL_UPDATES_URL: URL,
      T3CODE_MOBILE_UPDATES_ENABLED: "0",
    });
    expect(off.updates?.enabled).toBe(false);
  });

  it("add CallKit's voip mode beside audio, and the home-screen name", () => {
    const plist = withPersonalPhone(upstream, { T3CODE_IOS_PERSONAL_TEAM: "1" }).ios?.infoPlist;
    expect(plist?.UIBackgroundModes).toEqual(["audio", "voip"]);
    expect(plist?.CFBundleDisplayName).toBe("T3 Personal");
    expect(plist?.ITSAppUsesNonExemptEncryption).toBe(false);
  });
});
