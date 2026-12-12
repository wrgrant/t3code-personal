import { WORKBENCH_ATTRIBUTION } from "@t3tools/shared/personal/workbenchBrand";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Settings › About: upstream's required unofficial-fork attribution (README: workbenchBrand). */
export function WorkbenchAttribution() {
  return (
    <View className="px-1">
      <Text className="text-sm text-foreground-muted">{WORKBENCH_ATTRIBUTION}</Text>
    </View>
  );
}
