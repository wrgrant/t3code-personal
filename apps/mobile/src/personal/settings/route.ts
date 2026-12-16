import { useNavigation } from "@react-navigation/native";
import { msg, useGT } from "gt-react-native";

import { openSettings } from "../../features/settings/settings-navigation";
import type { RootStackNavigation } from "../../lib/root-stack-reset";

import { PersonalSettingsScreen } from "./PersonalSettingsScreen";

/**
 * Settings › Personal as a Settings page. `Stack.tsx` registers the screen and spreads its title
 * into upstream's records, and the Settings list puts its row at the top, beside the Work row.
 */
export const PERSONAL_ROUTE_TITLES = {
  SettingsPersonal: msg({ context: "settings page of T3 Personal's own settings" })`Personal`,
};

export { PersonalSettingsScreen };

/** The row at the top of the Settings list, as Work's row sits there. */
export function usePersonalSettingsRow() {
  const gt = useGT();
  const navigation = useNavigation<RootStackNavigation>();
  return {
    id: "SettingsPersonal",
    icon: "person.crop.circle" as const,
    label: gt({ context: "settings page of T3 Personal's own settings" })`Personal`,
    onPress: () => openSettings(navigation, "SettingsPersonal"),
  };
}
