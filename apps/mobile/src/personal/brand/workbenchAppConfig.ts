// Personal fork (README: workbenchBrand): with T3CODE_WORKBENCH=1 the phone build ships as
// "Workbench" with the fork's own icon, as upstream's TRADEMARK.md asks of forks. app.config.ts
// passes its variant and Info.plist through these; unset, they return upstream's unchanged.
import { WORKBENCH_NAME } from "@t3tools/shared/personal/workbenchBrand";

// Relative to apps/mobile; scripts/personal/workbench-icon.ts writes it (1024, no alpha).
const WORKBENCH_IOS_ICON = "../../assets/personal/workbench/icon-ios-1024.png";

type Env = Readonly<Record<string, string | undefined>>;

export const isWorkbenchBuild = (env: Env) => env.T3CODE_WORKBENCH === "1";

export function withWorkbenchVariant<
  V extends { appName: string; assets: { appIcon: string; iosIcon: string } },
>(variant: V, env: Env): V {
  if (!isWorkbenchBuild(env)) return variant;
  return {
    ...variant,
    appName: WORKBENCH_NAME,
    assets: { ...variant.assets, appIcon: WORKBENCH_IOS_ICON, iosIcon: WORKBENCH_IOS_ICON },
  };
}

/** The permission prompts name the app; upstream's say "T3 Code". */
export function workbenchInfoPlist(env: Env): Record<string, string> {
  if (!isWorkbenchBuild(env)) return {};
  // Info.plist strings, English like upstream's in app.config.ts (iOS localizes them per InfoPlist.strings).
  return {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Info.plist permission prompt
    NSLocalNetworkUsageDescription: `Allow ${WORKBENCH_NAME} to connect to your servers on your local network or tailnet.`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Info.plist permission prompt
    NSPhotoLibraryAddUsageDescription: `Allow ${WORKBENCH_NAME} to save images and videos to your photo library.`,
  };
}
