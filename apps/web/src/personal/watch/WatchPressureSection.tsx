import { useGT } from "gt-react";

import { commitNumberFieldOnEnter } from "~/components/settings/commitNumberFieldOnEnter";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "~/components/ui/number-field";
import { Switch } from "~/components/ui/switch";
import { type PressureSettings, usePressureSettings } from "./pressureSettings";

type MinutesKey = "tintMinutes" | "pulseMinutes" | "lockMinutes";

function MinutesField(props: { setting: MinutesKey; label: string }) {
  const gt = useGT();
  const value = usePressureSettings((settings) => settings[props.setting]);
  return (
    <NumberField
      size="sm"
      className="w-28"
      min={1}
      max={120}
      step={1}
      value={value}
      onValueCommitted={(next) => {
        if (next === null) return;
        usePressureSettings.setState({
          [props.setting]: Math.min(120, Math.max(1, Math.round(next))),
        } as Partial<PressureSettings>);
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={gt`Decrease`} />
        <NumberFieldInput aria-label={props.label} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={gt`Increase`} />
      </NumberFieldGroup>
    </NumberField>
  );
}

/** Settings › Personal › Watch: the pressure switch and its stage times, in minutes. */
export function WatchPressureSection() {
  const gt = useGT();
  const enabled = usePressureSettings((settings) => settings.enabled);
  return (
    <SettingsSection id="personal-watch" title={gt`Watch`}>
      <SettingsRow
        id="personal-watch-pressure"
        devicePreference
        title={gt`Watch pressure`}
        description={gt`A watched thread that finished and hasn't been opened tints its row, then pulses, then locks the app until you go back. Counts only while T3 is in front. Saved in this window.`}
        control={
          <Switch
            checked={enabled}
            aria-label={gt`Watch pressure`}
            onCheckedChange={(on) => usePressureSettings.setState({ enabled: on })}
          />
        }
      />
      {enabled ? (
        <>
          <SettingsRow
            id="personal-watch-tint"
            devicePreference
            title={gt`Tint after (min)`}
            control={<MinutesField setting="tintMinutes" label={gt`Tint after, minutes`} />}
          />
          <SettingsRow
            id="personal-watch-pulse"
            devicePreference
            title={gt`Pulse after (min)`}
            control={<MinutesField setting="pulseMinutes" label={gt`Pulse after, minutes`} />}
          />
          <SettingsRow
            id="personal-watch-lock"
            devicePreference
            title={gt`Lock after (min)`}
            control={<MinutesField setting="lockMinutes" label={gt`Lock after, minutes`} />}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
