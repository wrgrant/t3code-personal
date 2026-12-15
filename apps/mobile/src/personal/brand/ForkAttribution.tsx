import { FORK_ATTRIBUTION } from "@t3tools/shared/personal/forkAttribution";
import * as Application from "expo-application";
import * as Updates from "expo-updates";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/**
 * The JavaScript's own label. Bump it in a change you publish over the air
 * (scripts/personal/phone/publish-update) to see on the phone which JavaScript it runs.
 */
export const PHONE_JS_LABEL = "JS 4.0";

/** Which native build and which JavaScript the phone runs: its build's own, or an update. */
export function phoneVersionLine(): string {
  const build = `Build ${Application.nativeBuildVersion ?? "?"}`;
  if (!Updates.isEnabled || Updates.isEmbeddedLaunch || Updates.updateId === null) {
    return `${build} · ${PHONE_JS_LABEL} · built in`;
  }
  const at = Updates.createdAt?.toISOString().slice(0, 16).replace("T", " ");
  return `${build} · ${PHONE_JS_LABEL} · update ${Updates.updateId.slice(0, 8)}${at ? ` (${at} UTC)` : ""}`;
}

/** Settings › About: upstream's unofficial-fork attribution (README: forkAttribution), and the version. */
export function ForkAttribution() {
  return (
    <View className="gap-1 px-1">
      <Text className="text-sm text-foreground-muted">{FORK_ATTRIBUTION}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {phoneVersionLine()}
      </Text>
    </View>
  );
}
