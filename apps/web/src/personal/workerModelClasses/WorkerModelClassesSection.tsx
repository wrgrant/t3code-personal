import { isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import type { EnvironmentId, ServerProvider, ServerProviderModel } from "@t3tools/contracts";
import {
  DEFAULT_WORKER_MODEL_CLASSES_CONFIG,
  WORKER_MODEL_CLASSES,
  WORKER_MODEL_CLASSES_ROUTE,
  WORKER_MODEL_CLASS_METADATA,
  WORKER_MODEL_EFFORT_FALLBACK_CHOICES,
  readWorkerModelClassesConfig,
  type WorkerModelClass,
  type WorkerModelClassEntry,
  type WorkerModelClassesConfig,
} from "@t3tools/shared/personal/workerModelClasses";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import {
  personalServerCandidates,
  requestEnvironmentRoute,
  requestFirstAnswering,
} from "../environmentRequest";

const DEFAULT_EFFORT_SENTINEL = "__default__";

interface EffortChoice {
  readonly id: string;
  readonly label: string;
}

function providerLabel(provider: ServerProvider | undefined, fallbackId: string): string {
  if (!provider) return fallbackId;
  return provider.displayName?.trim() || provider.instanceId;
}

function isProviderHealthy(provider: ServerProvider | undefined): boolean {
  if (!provider) return false;
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated"
  );
}

function effortChoicesForModel(
  model: ServerProviderModel | undefined,
  extraHighLabel: string,
): ReadonlyArray<EffortChoice> {
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const reasoning = descriptors.find(isReasoningSelect);
  if (reasoning && reasoning.options.length > 0) {
    return reasoning.options.map((option) => ({ id: option.id, label: option.label }));
  }
  return WORKER_MODEL_EFFORT_FALLBACK_CHOICES.map((id) => ({
    id,
    label: id === "xhigh" ? extraHighLabel : id.charAt(0).toUpperCase() + id.slice(1),
  }));
}

function resolveActiveEntry(
  entries: ReadonlyArray<WorkerModelClassEntry>,
  providersById: ReadonlyMap<string, ServerProvider>,
): { readonly entry: WorkerModelClassEntry; readonly index: number } | null {
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const provider = providersById.get(entry.providerInstanceId);
    if (!isProviderHealthy(provider)) continue;
    const hasModel = provider?.models.some(
      (candidate) => candidate.slug.toLowerCase() === entry.model.toLowerCase(),
    );
    if (!hasModel) continue;
    return { entry, index };
  }
  return null;
}

function isDefaultConfig(config: WorkerModelClassesConfig): boolean {
  return WORKER_MODEL_CLASSES.every((modelClass) => {
    const current = config.classes[modelClass];
    const defaults = DEFAULT_WORKER_MODEL_CLASSES_CONFIG.classes[modelClass];
    if (current.length !== defaults.length) return false;
    return current.every((entry, index) => {
      const base = defaults[index];
      return (
        base !== undefined &&
        entry.providerInstanceId === base.providerInstanceId &&
        entry.model === base.model &&
        (entry.effort ?? "") === (base.effort ?? "")
      );
    });
  });
}

/**
 * Settings › Personal › Worker model classes: configure the cross-provider `fast`, `standard`, and
 * `heavy` worker tiers used by `delegate_task` and advertised in `orchestrator_capabilities`.
 */
export function WorkerModelClassesSection({
  providersOverride,
}: {
  readonly providersOverride?: ReadonlyArray<ServerProvider>;
} = {}) {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const providersByEnvironment = useEnvironmentProviders();
  const [candidates] = useState(() => personalServerCandidates(primary, connected));
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [config, setConfig] = useState<WorkerModelClassesConfig>(
    DEFAULT_WORKER_MODEL_CLASSES_CONFIG,
  );
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's worker model classes when shown
  useEffect(() => {
    let live = true;
    void requestFirstAnswering(candidates, WORKER_MODEL_CLASSES_ROUTE).then((answer) => {
      if (!live || answer === null) return;
      setEnvironmentId(answer.environmentId);
      setConfig(readWorkerModelClassesConfig(answer.body));
    });
    return () => {
      live = false;
    };
  }, [candidates]);

  const effectiveEnvId = environmentId ?? primary;
  const providers =
    providersOverride ??
    (effectiveEnvId ? providersByEnvironment.get(effectiveEnvId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const providersById = new Map<string, ServerProvider>(
    providers.map((provider) => [provider.instanceId, provider]),
  );

  const persist = (next: WorkerModelClassesConfig, reset = false) => {
    setConfig(next);
    if (environmentId === null) return;
    setSaving(true);
    void requestEnvironmentRoute(environmentId, WORKER_MODEL_CLASSES_ROUTE, {
      method: "POST",
      body: JSON.stringify(reset ? { reset: true } : { classes: next.classes }),
    }).then(
      (body) => {
        setConfig(readWorkerModelClassesConfig(body));
        setSaving(false);
      },
      (cause) => {
        setSaving(false);
        toastManager.add({
          type: "error",
          title: gt`Could not save worker model classes`,
          description: cause instanceof Error ? cause.message : String(cause),
        });
      },
    );
  };

  const updateClassEntries = (
    modelClass: WorkerModelClass,
    updater: (
      entries: ReadonlyArray<WorkerModelClassEntry>,
    ) => ReadonlyArray<WorkerModelClassEntry>,
  ) => {
    const nextEntries = updater(config.classes[modelClass]);
    if (nextEntries.length === 0) return;
    persist({
      ...config,
      classes: {
        ...config.classes,
        [modelClass]: nextEntries,
      },
    });
  };

  const handleReset = () => {
    persist(DEFAULT_WORKER_MODEL_CLASSES_CONFIG, true);
  };

  const pickFallbackCandidate = (
    existing: ReadonlyArray<WorkerModelClassEntry>,
  ): WorkerModelClassEntry => {
    const usedProviders = new Set(existing.map((entry) => entry.providerInstanceId));
    const unusedProvider =
      providers.find(
        (provider) =>
          isProviderHealthy(provider) &&
          !usedProviders.has(provider.instanceId) &&
          provider.models.length > 0,
      ) ??
      providers.find((provider) => provider.models.length > 0) ??
      providers[0];
    if (unusedProvider) {
      return {
        providerInstanceId: unusedProvider.instanceId,
        model: unusedProvider.models[0]?.slug ?? "default",
        effort: "medium",
      };
    }
    return { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "medium" };
  };

  const customized = !isDefaultConfig(config);

  return (
    <SettingsSection
      id="personal-worker-model-classes"
      title={gt`Worker model classes`}
      description={gt`Cross-provider model tiers for delegated workers. Agents choose fast, standard, or heavy; T3 resolves the first enabled provider and model in each list.`}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={saving || !customized}
          onClick={handleReset}
          data-testid="worker-model-classes-reset"
        >
          <RotateCcwIcon className="size-3.5" />
          {gt`Reset to defaults`}
        </Button>
      }
      data-testid="worker-model-classes"
    >
      <div className="divide-y">
        {WORKER_MODEL_CLASSES.map((modelClass) => {
          const meta = WORKER_MODEL_CLASS_METADATA[modelClass];
          const entries = config.classes[modelClass];
          const active = resolveActiveEntry(entries, providersById);
          const seenRowKeys = new Map<string, number>();
          const keyedEntries = entries.map((entry) => {
            const baseKey = `${modelClass}:${entry.providerInstanceId}:${entry.model}:${entry.effort ?? ""}`;
            const count = (seenRowKeys.get(baseKey) ?? 0) + 1;
            seenRowKeys.set(baseKey, count);
            return { entry, rowKey: `${baseKey}#${count}` };
          });
          return (
            <div
              key={modelClass}
              className="space-y-3 px-3 py-3 sm:px-4"
              data-worker-model-class={modelClass}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-sm">{meta.label}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {modelClass}
                    </code>
                  </div>
                  <p className="text-muted-foreground text-xs">{meta.description}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {active ? (
                    <span
                      className="rounded-full border border-success/30 bg-success/10 px-2 py-0.5 text-2xs text-success-foreground"
                      data-active-resolution={modelClass}
                    >
                      {active.index === 0 ? gt`Active` : gt`Fallback #${String(active.index + 1)}`}:{" "}
                      {active.entry.providerInstanceId}/{active.entry.model}
                      {active.entry.effort ? ` (${active.entry.effort})` : ""}
                    </span>
                  ) : providers.length > 0 ? (
                    <span className="rounded-full border border-warning/30 bg-warning-surface px-2 py-0.5 text-2xs text-warning-foreground">
                      {gt`No enabled provider matched`}
                    </span>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={saving || entries.length >= 16}
                    onClick={() =>
                      updateClassEntries(modelClass, (prev) => [
                        ...prev,
                        pickFallbackCandidate(prev),
                      ])
                    }
                    data-testid={`worker-model-class-add-${modelClass}`}
                  >
                    <PlusIcon className="size-3.5" />
                    {gt`Add fallback`}
                  </Button>
                </div>
              </div>

              <ol className="space-y-2">
                {keyedEntries.map(({ entry, rowKey }, index) => {
                  const provider = providersById.get(entry.providerInstanceId);
                  const providerOptions: ReadonlyArray<{
                    readonly id: string;
                    readonly label: string;
                    readonly healthy: boolean;
                  }> = [
                    ...providers.map((candidate) => ({
                      id: candidate.instanceId,
                      label: providerLabel(candidate, candidate.instanceId),
                      healthy: isProviderHealthy(candidate),
                    })),
                    ...(provider
                      ? []
                      : [
                          {
                            id: entry.providerInstanceId,
                            label: entry.providerInstanceId,
                            healthy: false,
                          },
                        ]),
                  ];
                  const modelOptions: ReadonlyArray<{
                    readonly slug: string;
                    readonly name: string;
                  }> = [
                    ...(provider?.models ?? []).map((candidate) => ({
                      slug: candidate.slug,
                      name: candidate.name || candidate.slug,
                    })),
                    ...(provider?.models.some((candidate) => candidate.slug === entry.model)
                      ? []
                      : [{ slug: entry.model, name: entry.model }]),
                  ];
                  const matchedModel = provider?.models.find(
                    (candidate) => candidate.slug === entry.model,
                  );
                  const effortChoices = effortChoicesForModel(matchedModel, gt`Extra high`);
                  const effortValue = entry.effort ?? DEFAULT_EFFORT_SENTINEL;
                  const effortOptions: ReadonlyArray<EffortChoice> = [
                    { id: DEFAULT_EFFORT_SENTINEL, label: gt`Default` },
                    ...effortChoices,
                    ...(entry.effort && !effortChoices.some((choice) => choice.id === entry.effort)
                      ? [{ id: entry.effort, label: entry.effort }]
                      : []),
                  ];

                  return (
                    <li
                      key={rowKey}
                      className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/25 px-2.5 py-2"
                    >
                      <span className="w-16 shrink-0 font-medium text-2xs text-muted-foreground">
                        {index === 0 ? gt`Preferred` : gt`Fallback #${String(index + 1)}`}
                      </span>

                      <Select
                        value={entry.providerInstanceId}
                        onValueChange={(nextProviderId) => {
                          if (!nextProviderId) return;
                          const nextProvider = providersById.get(nextProviderId);
                          const nextModel =
                            nextProvider?.models[0]?.slug ??
                            (nextProviderId === entry.providerInstanceId ? entry.model : "default");
                          updateClassEntries(modelClass, (prev) =>
                            prev.map((item, itemIndex) =>
                              itemIndex === index
                                ? {
                                    ...item,
                                    providerInstanceId: nextProviderId,
                                    model: nextModel,
                                  }
                                : item,
                            ),
                          );
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-40"
                          aria-label={gt`${{ tier: meta.label }} provider #${String(index + 1)}`}
                        >
                          <SelectValue>
                            {providerLabel(provider, entry.providerInstanceId)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {providerOptions.map((option) => (
                            <SelectItem key={option.id} value={option.id}>
                              {option.label}
                              {!option.healthy && providers.length > 0
                                ? ` (${gt`unavailable`})`
                                : ""}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <Select
                        value={entry.model}
                        onValueChange={(nextModel) => {
                          if (!nextModel) return;
                          updateClassEntries(modelClass, (prev) =>
                            prev.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, model: nextModel } : item,
                            ),
                          );
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="min-w-48 flex-1"
                          aria-label={gt`${{ tier: meta.label }} model #${String(index + 1)}`}
                        >
                          <SelectValue>{matchedModel?.name || entry.model}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {modelOptions.map((option) => (
                            <SelectItem key={option.slug} value={option.slug}>
                              {option.name}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <Select
                        value={effortValue}
                        onValueChange={(nextEffort) => {
                          if (!nextEffort) return;
                          updateClassEntries(modelClass, (prev) =>
                            prev.map((item, itemIndex) => {
                              if (itemIndex !== index) return item;
                              if (nextEffort === DEFAULT_EFFORT_SENTINEL) {
                                const { effort: _removed, ...rest } = item;
                                return rest;
                              }
                              return { ...item, effort: nextEffort };
                            }),
                          );
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-28"
                          aria-label={gt`${{ tier: meta.label }} effort #${String(index + 1)}`}
                        >
                          <SelectValue>
                            {effortOptions.find((choice) => choice.id === effortValue)?.label ??
                              effortValue}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {effortOptions.map((choice) => (
                            <SelectItem key={choice.id} value={choice.id}>
                              {choice.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <div className="ms-auto flex items-center gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={saving || index === 0}
                          aria-label={gt`Move up`}
                          onClick={() =>
                            updateClassEntries(modelClass, (prev) => {
                              const copy = [...prev];
                              const current = copy[index];
                              const above = copy[index - 1];
                              if (!current || !above) return prev;
                              copy[index - 1] = current;
                              copy[index] = above;
                              return copy;
                            })
                          }
                        >
                          <ArrowUpIcon className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={saving || index === entries.length - 1}
                          aria-label={gt`Move down`}
                          onClick={() =>
                            updateClassEntries(modelClass, (prev) => {
                              const copy = [...prev];
                              const current = copy[index];
                              const below = copy[index + 1];
                              if (!current || !below) return prev;
                              copy[index + 1] = current;
                              copy[index] = below;
                              return copy;
                            })
                          }
                        >
                          <ArrowDownIcon className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={saving || entries.length <= 1}
                          aria-label={gt`Remove`}
                          onClick={() =>
                            updateClassEntries(modelClass, (prev) =>
                              prev.filter((_, itemIndex) => itemIndex !== index),
                            )
                          }
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}
