import { FORK_ATTRIBUTION, FORK_NAME } from "@t3tools/shared/personal/forkAttribution";

import { SettingsRow } from "~/components/settings/settingsLayout";

/** Settings › About: the fork's name and upstream's unofficial-fork attribution (README: forkAttribution). */
export function ForkAttributionRow() {
  return (
    <SettingsRow id="personal-fork-attribution" title={FORK_NAME} description={FORK_ATTRIBUTION} />
  );
}
