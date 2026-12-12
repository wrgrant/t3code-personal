import { WORKBENCH_ATTRIBUTION, WORKBENCH_NAME } from "@t3tools/shared/personal/workbenchBrand";

import { SettingsRow } from "~/components/settings/settingsLayout";

/** Settings › About: the fork's name and upstream's required unofficial-fork attribution. */
export function WorkbenchAttributionRow() {
  return (
    <SettingsRow
      id="personal-workbench-attribution"
      title={WORKBENCH_NAME}
      description={WORKBENCH_ATTRIBUTION}
    />
  );
}
