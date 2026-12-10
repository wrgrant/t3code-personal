import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { commitNumberFieldOnEnter } from "~/components/settings/commitNumberFieldOnEnter";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "~/components/ui/number-field";
import { Switch } from "~/components/ui/switch";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import {
  personalServerCandidates,
  requestEnvironmentRoute,
  requestFirstAnswering,
} from "../environmentRequest";

const ROUTE = "/api/personal/memory-recall";

interface RecallSettings {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly threadThreshold: number;
  readonly daemonUp: boolean;
}

type Key = "threshold" | "threadThreshold";

/** Settings › Personal › Memory recall: the switch and the two lifts, kept on the fork server. */
export function MemoryRecallSection() {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const [candidates] = useState(() => personalServerCandidates(primary, connected));
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [settings, setSettings] = useState<RecallSettings | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's settings when shown
  useEffect(() => {
    let live = true;
    void requestFirstAnswering(candidates, ROUTE).then((answer) => {
      if (!live || answer === null) return;
      setEnvironmentId(answer.environmentId);
      setSettings(answer.body as RecallSettings);
    });
    return () => {
      live = false;
    };
  }, [candidates]);

  const save = (patch: Partial<Pick<RecallSettings, "enabled" | Key>>) => {
    if (environmentId === null) return;
    void requestEnvironmentRoute(environmentId, ROUTE, {
      method: "POST",
      body: JSON.stringify(patch),
    }).then(
      (body) => setSettings(body as RecallSettings),
      () => undefined,
    );
  };

  if (settings === null) return null;
  const lift = (key: Key, label: string) => (
    <NumberField
      size="sm"
      className="w-24"
      min={0}
      max={1}
      step={0.005}
      value={settings[key]}
      onValueCommitted={(next) => {
        if (next === null || next === settings[key]) return;
        save({ [key]: Math.min(1, Math.max(0, next)) });
      }}
    >
      <NumberFieldGroup>
        <NumberFieldInput aria-label={label} onKeyDown={commitNumberFieldOnEnter} />
      </NumberFieldGroup>
    </NumberField>
  );
  return (
    <SettingsSection id="personal-memory-recall" title={gt`Memory recall`}>
      <SettingsRow
        id="personal-memory-recall-enabled"
        title={gt`First-message recall`}
        description={
          settings.daemonUp
            ? gt`A new thread's first message carries the vault notes, threads and open items it's about. Every provider.`
            : gt`vault-search isn't answering on the server's machine, so nothing is recalled.`
        }
        control={
          <Switch
            checked={settings.enabled}
            aria-label={gt`First-message recall`}
            onCheckedChange={(enabled) => save({ enabled })}
          />
        }
      />
      {settings.enabled ? (
        <>
          <SettingsRow
            id="personal-memory-recall-threshold"
            title={gt`Note lift`}
            description={gt`How far a note must beat the message's other matches. Higher recalls fewer.`}
            control={lift("threshold", gt`Note lift`)}
          />
          <SettingsRow
            id="personal-memory-recall-thread-threshold"
            title={gt`Thread lift`}
            control={lift("threadThreshold", gt`Thread lift`)}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
