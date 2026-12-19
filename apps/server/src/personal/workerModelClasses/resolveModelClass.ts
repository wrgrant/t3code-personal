import {
  OrchestratorMcpFailure,
  type OrchestratorMcpModelClassSummary,
  type OrchestratorMcpTarget,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  WORKER_MODEL_CLASS_METADATA,
  WORKER_MODEL_CLASSES,
  type WorkerModelClass,
  type WorkerModelClassesConfig,
} from "@t3tools/shared/personal/workerModelClasses";
import * as Effect from "effect/Effect";

import * as WorkerModelClassesStore from "./workerModelClasses.ts";

const REASONING_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];

export interface ResolvedWorkerModelClass {
  readonly modelClass: WorkerModelClass;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly effort: string | null;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly fallbackIndex: number;
}

/** Maps a class entry's `effort` string onto the target model's reasoning select descriptor, if any. */
export function resolveEffortOptions(
  model: ServerProviderModel,
  effort: string | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (effort === undefined) return undefined;
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<typeof descriptor, { readonly type: "select" }> =>
      descriptor.type === "select",
  );
  const descriptor =
    selectDescriptors.find((candidate) => candidate.role === "reasoning") ??
    REASONING_EFFORT_OPTION_IDS.map((id) =>
      selectDescriptors.find((candidate) => candidate.id === id),
    ).find((candidate) => candidate !== undefined);
  if (descriptor === undefined) return undefined;
  const normalized = effort.trim().toLowerCase();
  const choice =
    descriptor.options.find((option) => option.id === effort) ??
    descriptor.options.find((option) => option.id.toLowerCase() === normalized) ??
    descriptor.options.find((option) => option.label.toLowerCase() === normalized);
  if (choice === undefined) return undefined;
  return [{ id: descriptor.id, value: choice.id }];
}

function findAdvertisedModel(
  provider: ServerProvider,
  modelSlug: string,
): ServerProviderModel | undefined {
  const exact = provider.models.find((candidate) => candidate.slug === modelSlug);
  if (exact !== undefined) return exact;
  const lower = modelSlug.toLowerCase();
  return provider.models.find((candidate) => candidate.slug.toLowerCase() === lower);
}

/**
 * Resolves a worker model class (`fast` | `standard` | `heavy`) to the first available provider +
 * model in the user's configured preference list.
 */
export function resolveWorkerModelClass(input: {
  readonly modelClass: WorkerModelClass;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly isProviderRunnable: (provider: ServerProvider) => boolean;
  readonly config?: WorkerModelClassesConfig;
}): ResolvedWorkerModelClass | null {
  const config = input.config ?? WorkerModelClassesStore.current();
  const entries = config.classes[input.modelClass];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const provider = input.providers.find(
      (candidate) => candidate.instanceId === entry.providerInstanceId,
    );
    if (provider === undefined || !input.isProviderRunnable(provider)) continue;
    const model = findAdvertisedModel(provider, entry.model);
    if (model === undefined) continue;
    const options = resolveEffortOptions(model, entry.effort);
    return {
      modelClass: input.modelClass,
      providerInstanceId: provider.instanceId,
      model: model.slug,
      effort: entry.effort ?? null,
      options,
      fallbackIndex: index,
    };
  }
  return null;
}

/** Builds the `modelClasses` summary exposed by `orchestrator_capabilities`. */
export function summarizeWorkerModelClasses(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly isProviderRunnable: (provider: ServerProvider) => boolean;
  readonly config?: WorkerModelClassesConfig;
}): ReadonlyArray<OrchestratorMcpModelClassSummary> {
  return WORKER_MODEL_CLASSES.map((modelClass) => {
    const resolved = resolveWorkerModelClass({
      modelClass,
      providers: input.providers,
      isProviderRunnable: input.isProviderRunnable,
      ...(input.config === undefined ? {} : { config: input.config }),
    });
    const description = WORKER_MODEL_CLASS_METADATA[modelClass].description;
    if (resolved === null) {
      return {
        modelClass,
        description,
        available: false,
        providerInstanceId: null,
        model: null,
        effort: null,
      };
    }
    return {
      modelClass,
      description,
      available: true,
      providerInstanceId: resolved.providerInstanceId,
      model: resolved.model,
      effort: resolved.effort,
      ...(resolved.options === undefined ? {} : { options: resolved.options }),
    };
  });
}

function mergeOptions(
  base: ReadonlyArray<ProviderOptionSelection> | undefined,
  override: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (override === undefined) return base;
  if (override.length === 0) return [];
  if (base === undefined || base.length === 0) return override;
  const merged = new Map<string, ProviderOptionSelection>();
  for (const selection of base) merged.set(selection.id, selection);
  for (const selection of override) merged.set(selection.id, selection);
  return [...merged.values()];
}

/**
 * Applies `modelClass` (top-level or `target.modelClass`) onto a `delegate_task` target unless an
 * explicit `providerInstanceId`, `driverKind`, or `model` was specified.
 */
export function applyWorkerModelClass(input: {
  readonly modelClass: WorkerModelClass | undefined;
  readonly target: OrchestratorMcpTarget | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly isProviderRunnable: (provider: ServerProvider) => boolean | Effect.Effect<boolean>;
  readonly config?: WorkerModelClassesConfig;
}): Effect.Effect<OrchestratorMcpTarget | undefined, OrchestratorMcpFailure> {
  const requestedClass = input.modelClass ?? input.target?.modelClass;
  if (requestedClass === undefined) {
    return Effect.succeed(input.target);
  }
  const hasExplicitTarget =
    input.target?.providerInstanceId !== undefined ||
    input.target?.driverKind !== undefined ||
    input.target?.model !== undefined;
  if (hasExplicitTarget) {
    return Effect.succeed(input.target);
  }
  return Effect.gen(function* () {
    const runnableIds = new Set<ProviderInstanceId>();
    for (const provider of input.providers) {
      const check = input.isProviderRunnable(provider);
      const ok = typeof check === "boolean" ? check : yield* check;
      if (ok) runnableIds.add(provider.instanceId);
    }
    const resolved = resolveWorkerModelClass({
      modelClass: requestedClass,
      providers: input.providers,
      isProviderRunnable: (provider) => runnableIds.has(provider.instanceId),
      ...(input.config === undefined ? {} : { config: input.config }),
    });
    if (resolved === null) {
      const config = input.config ?? WorkerModelClassesStore.current();
      const tried = config.classes[requestedClass]
        .map((entry) => `${entry.providerInstanceId}/${entry.model}`)
        .join(", ");
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `Worker model class "${requestedClass}" has no available provider/model (tried: ${tried || "none"}). Check orchestrator_capabilities or configure Settings › Personal › Worker model classes.`,
      });
    }
    const options = mergeOptions(resolved.options, input.target?.options);
    return {
      ...input.target,
      providerInstanceId: resolved.providerInstanceId,
      model: resolved.model,
      ...(options === undefined ? {} : { options }),
    };
  });
}

/**
 * Convenience wrapper for `OrchestratorMcpService.delegateTask` to keep the upstream hook to a
 * single call.
 */
export function resolveDelegateTargetClass(input: {
  readonly modelClass: WorkerModelClass | undefined;
  readonly target: OrchestratorMcpTarget | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly skipProjectEnablementFilter: boolean;
  readonly loadCapableIds: () => Effect.Effect<ReadonlySet<ProviderInstanceId>>;
  readonly isEnabledForProject: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  readonly hasNoConstraints: (provider: ServerProvider, capable: boolean) => boolean;
}): Effect.Effect<OrchestratorMcpTarget | undefined, OrchestratorMcpFailure> {
  const isProviderRunnable = Effect.fn("workerModelClasses.isProviderRunnable")(function* (
    provider: ServerProvider,
  ) {
    const capable = yield* input.loadCapableIds();
    const enabled =
      input.skipProjectEnablementFilter || (yield* input.isEnabledForProject(provider.instanceId));
    return input.hasNoConstraints(
      enabled ? provider : { ...provider, enabled: false },
      capable.has(provider.instanceId),
    );
  });
  return applyWorkerModelClass({
    modelClass: input.modelClass,
    target: input.target,
    providers: input.providers,
    isProviderRunnable,
  });
}
