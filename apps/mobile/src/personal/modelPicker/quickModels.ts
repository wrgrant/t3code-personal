/** The models the quick picker lists before "All models". */
export const QUICK_MODEL_LIMIT = 6;

export interface QuickModelRef {
  readonly instanceId: string;
  readonly model: string;
}

interface QuickModelOption {
  readonly key: string;
  readonly slug: string;
  readonly selection: QuickModelRef;
  readonly isUnavailable?: boolean;
  readonly isHidden?: boolean;
}

/** A thread's model may be a saved alias of the catalog slug. */
const matches = (option: QuickModelOption, ref: QuickModelRef) =>
  option.selection.instanceId === ref.instanceId &&
  (option.slug === ref.model || option.selection.model === ref.model);

/**
 * Models used lately, newest first and once each, from the threads' own model selections: what
 * William actually runs, with no list of its own to keep.
 */
export function recentModelRefs(
  threads: ReadonlyArray<{
    readonly modelSelection: QuickModelRef;
    readonly latestUserMessageAt: string | null;
    readonly updatedAt: string;
    readonly archivedAt?: string | null;
  }>,
): ReadonlyArray<QuickModelRef> {
  const seen = new Set<string>();
  const refs: QuickModelRef[] = [];
  const at = (thread: (typeof threads)[number]) => thread.latestUserMessageAt ?? thread.updatedAt;
  for (const thread of [...threads].sort((a, b) => at(b).localeCompare(at(a)))) {
    const key = `${thread.modelSelection.instanceId}:${thread.modelSelection.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ instanceId: thread.modelSelection.instanceId, model: thread.modelSelection.model });
  }
  return refs;
}

/**
 * The quick list: pinned models (the server's favorites) first, then recent ones, at most `limit`.
 * The thread's current model always shows, taking the last place when the list is full. With no
 * pins and no history, each provider's first model fills in, so a fresh install isn't empty.
 */
export function quickModels<T extends QuickModelOption>(input: {
  readonly options: ReadonlyArray<T>;
  readonly pinnedKeys: ReadonlySet<string>;
  readonly recent: ReadonlyArray<QuickModelRef>;
  readonly current: QuickModelRef | null;
  readonly limit?: number;
}): ReadonlyArray<T> {
  const limit = input.limit ?? QUICK_MODEL_LIMIT;
  const usable = input.options.filter((option) => option.isUnavailable !== true);
  const picked: T[] = [];
  const add = (option: T | undefined) => {
    if (option !== undefined && !picked.includes(option)) picked.push(option);
  };
  for (const option of usable) if (input.pinnedKeys.has(option.key)) add(option);
  for (const ref of input.recent) {
    add(usable.find((option) => option.isHidden !== true && matches(option, ref)));
  }
  if (picked.length === 0) {
    const firstPerProvider = new Map<string, T>();
    for (const option of usable) {
      if (option.isHidden !== true && !firstPerProvider.has(option.selection.instanceId)) {
        firstPerProvider.set(option.selection.instanceId, option);
      }
    }
    for (const option of firstPerProvider.values()) add(option);
  }
  const list = picked.slice(0, limit);
  const current =
    input.current === null
      ? undefined
      : input.options.find((option) => matches(option, input.current!));
  if (current !== undefined && !list.includes(current)) {
    if (list.length === limit) list[limit - 1] = current;
    else list.push(current);
  }
  return list;
}
