import { FORK_ATTRIBUTION } from "@t3tools/shared/personal/forkAttribution";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Settings › About: upstream's unofficial-fork attribution (README: forkAttribution). */
export function ForkAttribution() {
  return (
    <View className="px-1">
      <Text className="text-sm text-foreground-muted">{FORK_ATTRIBUTION}</Text>
    </View>
  );
}
