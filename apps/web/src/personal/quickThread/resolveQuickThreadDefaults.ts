import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type RuntimeMode,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import {
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";

export interface QuickThreadDefaults {
  readonly projectTitle: string;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  /** The project's provider instances and their models, for the model row. */
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}

/**
 * The model and permissions a new thread in this project gets, resolved with upstream's own
 * helpers: the project's configured model, else the thread being left, else the provider default,
 * with the usage-limit fallback applied.
 */
export function resolveQuickThreadDefaults(
  projectRef: ScopedProjectRef,
  carrySelection: ModelSelection | null,
): QuickThreadDefaults {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(projectRef.environmentId);
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const providers = config?.providers ?? [];
  const project = readProjects().find(
    (candidate) =>
      candidate.id === projectRef.projectId && candidate.environmentId === projectRef.environmentId,
  );
  const projectSettings = resolveProjectSettings(settings, project?.id ?? null, project);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      projectSettings.settings.defaultModelSelection ??
      carrySelection ??
      resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  return {
    projectTitle: project?.title ?? "",
    modelSelection: resolution.selection,
    runtimeMode: projectSettings.settings.defaultRuntimeMode,
    entries: providerInstanceEntriesFor(providers, settings, projectRef.projectId),
  };
}
