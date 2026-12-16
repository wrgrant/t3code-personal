import { useAtomValue } from "@effect/atom-react";
import {
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  sidebarRowLayoutEditedAt,
  storedSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { QUIET_STORED_ROW_LAYOUT } from "@t3tools/shared/personal/rowParts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

const QUIET_LAYOUT = resolveSidebarRowLayout({}, QUIET_STORED_ROW_LAYOUT);

/**
 * The desktop's quiet row as a one-tap preset in Settings › Thread rows: the title, then the age
 * and the quiet status, one line. Saved like any edit, so the lanes above show it and can change it,
 * and Reset still returns the phone's own layout.
 */
export function QuietRowPreset() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);
  const current = resolveSidebarRowLayout(
    AsyncResult.isSuccess(preferences) ? (preferences.value.threadRowLayout ?? {}) : {},
    MOBILE_DEFAULT_STORED_LAYOUT,
  );
  const inUse = isDefaultSidebarRowLayout(current, QUIET_STORED_ROW_LAYOUT);
  return (
    <View className="gap-2">
      <View className="rounded-full bg-grouped-card">
        <Button
          label={inUse ? gt`Quiet row in use` : gt`Use the quiet row`}
          tone="text"
          fullWidth
          disabled={!ready || inUse}
          onPress={() => {
            void save({
              transform: (saved) => ({
                threadRowLayout: storedSidebarRowLayout(QUIET_LAYOUT, MOBILE_DEFAULT_STORED_LAYOUT),
                threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
                  saved.threadRowLayoutSetAt ?? "",
                  new Date().toISOString(),
                ),
              }),
            });
          }}
        />
      </View>
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {gt`The desktop's row: the title, then its time and quiet status, on one line.`}
      </Text>
    </View>
  );
}
