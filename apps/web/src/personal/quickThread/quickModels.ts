import {
  getDescriptorStringValue,
  isReasoningSelect,
  replaceDescriptorCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type {
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { ProviderInstanceEntry } from "~/providerInstances";
import { getProviderModelCapabilities } from "~/providerModels";

export interface QuickModelChoice {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly label: string;
  readonly entry: ProviderInstanceEntry;
}

const sameModel = (left: { instanceId: string; model: string }, right: ModelSelection) =>
  left.instanceId === right.instanceId && left.model === right.model;

/**
 * The models the quick thread offers: your favorites, most recently used first (`recent` is newest
 * first). Without favorites it offers only `fallback`, the model a new thread would get anyway.
 */
export function rankQuickModels(input: {
  favorites: ReadonlyArray<{ readonly provider: ProviderInstanceId; readonly model: string }>;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  recent: ReadonlyArray<ModelSelection>;
  fallback: ModelSelection | null;
}): QuickModelChoice[] {
  const entries = new Map(
    input.entries.filter((entry) => entry.enabled).map((entry) => [entry.instanceId, entry]),
  );
  const choice = (instanceId: ProviderInstanceId, model: string): QuickModelChoice | null => {
    const entry = entries.get(instanceId);
    const known = entry?.models.find((candidate) => candidate.slug === model);
    return entry && known
      ? { id: `${instanceId}:${model}`, instanceId, model, label: known.name, entry }
      : null;
  };
  const favorites = input.favorites.flatMap((favorite) => {
    const found = choice(favorite.provider, favorite.model);
    return found ? [found] : [];
  });
  const fallback = input.fallback ? choice(input.fallback.instanceId, input.fallback.model) : null;
  const pool = favorites.length > 0 ? favorites : fallback ? [fallback] : [];
  const rank = (candidate: QuickModelChoice) => {
    const index = input.recent.findIndex((selection) => sameModel(candidate, selection));
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  return pool.toSorted((left, right) => rank(left) - rank(right));
}

/** The options this model was last sent with, newest first across `recent`. */
export function rememberedOptions(
  choice: QuickModelChoice,
  recent: ReadonlyArray<ModelSelection>,
): ReadonlyArray<ProviderOptionSelection> {
  return recent.find((selection) => sameModel(choice, selection))?.options ?? [];
}

/** The model's reasoning-effort control, or null when it has none. */
export function effortControl(
  choice: QuickModelChoice,
  options: ReadonlyArray<ProviderOptionSelection>,
) {
  const caps = getProviderModelCapabilities(
    choice.entry.models,
    choice.model,
    choice.entry.driverKind,
  );
  const descriptors = getProviderOptionDescriptors({ caps, selections: options });
  const descriptor = descriptors.find(isReasoningSelect);
  if (!descriptor) return null;
  return {
    levels: selectableProviderOptionChoices(descriptor),
    current: getDescriptorStringValue(descriptor) ?? null,
    choose: (value: string): ReadonlyArray<ProviderOptionSelection> =>
      buildProviderOptionSelectionsFromDescriptors(
        replaceDescriptorCurrentValue(descriptors, descriptor.id, value),
      ) ?? [],
  };
}

/** Models sent from the quick thread, newest first, with the options each was last sent with. */
export const useQuickModelRecents = create<{ recent: ReadonlyArray<ModelSelection> }>()(
  persist(() => ({ recent: [] as ReadonlyArray<ModelSelection> }), {
    name: "t3-personal:quick-thread-models",
    storage: createJSONStorage(() => localStorage),
  }),
);

export function rememberQuickModel(selection: ModelSelection): void {
  useQuickModelRecents.setState((state) => ({
    recent: [selection, ...state.recent.filter((entry) => !sameModel(selection, entry))].slice(
      0,
      20,
    ),
  }));
}
