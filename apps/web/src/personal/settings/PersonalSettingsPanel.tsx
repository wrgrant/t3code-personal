import { useGT } from "gt-react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Switch } from "~/components/ui/switch";
import { useComposerVimStore } from "../composerVim/composerVimStore";
import { DefaultToolsSection } from "../threadTools/DefaultToolsSection";

/** Settings › Personal: the fork's own settings. */
export function PersonalSettingsPanel() {
  const gt = useGT();
  const vim = useComposerVimStore((state) => state.enabled);
  return (
    <SettingsPageContainer>
      <DefaultToolsSection />
      <SettingsSection id="personal-composer" title={gt`Composer`}>
        <SettingsRow
          id="personal-composer-vim"
          devicePreference
          title={gt`Vim mode`}
          description={gt`Esc for normal mode; i, a, A, I or o to type. Saved in this window.`}
          control={
            <Switch
              checked={vim}
              aria-label={gt`Composer vim mode`}
              onCheckedChange={(enabled) => useComposerVimStore.setState({ enabled })}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
