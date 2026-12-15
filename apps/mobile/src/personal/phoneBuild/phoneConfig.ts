import type { ExpoConfig } from "expo/config";

/**
 * Fork builds (`T3CODE_IOS_PERSONAL_TEAM=1`, README: phoneBuild): signed updates from the fork
 * server (off without `T3_PERSONAL_UPDATES_URL`, so they never poll EAS), the `voip` background
 * mode CallKit needs (without it every CallKit request fails as unentitled), and the home-screen name.
 */ export const PERSONAL_UPDATES_CERTIFICATE =
  "./src/personal/updates/code-signing-certificate.crt";

export function withPersonalPhone(
  config: ExpoConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ExpoConfig {
  if (env.T3CODE_IOS_PERSONAL_TEAM !== "1") return config;
  const updatesUrl = env.T3_PERSONAL_UPDATES_URL?.trim() || undefined;
  const backgroundModes = (config.ios?.infoPlist?.UIBackgroundModes as string[] | undefined) ?? [];
  return {
    ...config,
    updates: {
      ...config.updates,
      enabled: updatesUrl !== undefined && env.T3CODE_MOBILE_UPDATES_ENABLED !== "0",
      ...(updatesUrl !== undefined ? { url: updatesUrl } : {}),
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
      codeSigningCertificate: PERSONAL_UPDATES_CERTIFICATE,
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
    },
    ios: {
      ...config.ios,
      infoPlist: {
        ...config.ios?.infoPlist,
        CFBundleDisplayName: "T3 Personal",
        UIBackgroundModes: [...new Set([...backgroundModes, "voip"])],
      },
    },
  };
}
