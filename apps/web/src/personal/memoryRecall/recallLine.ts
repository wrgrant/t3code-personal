/** What the server gave a thread's first message: its recall route's answer, per message id. */
export interface RecalledNote {
  readonly path: string;
  readonly title: string;
  readonly lift: number;
}
export interface RecalledThread {
  readonly threadId: string;
  readonly title: string;
  readonly link: string | null;
  readonly updatedAt: string | null;
}
export interface RecalledItem {
  readonly ref: string;
  readonly title: string;
  readonly status: string;
  readonly ownerThreadId: string;
  readonly ownerThreadTitle: string | null;
}
export interface Recall {
  readonly notes: ReadonlyArray<RecalledNote>;
  readonly threads: ReadonlyArray<RecalledThread>;
  readonly items?: ReadonlyArray<RecalledItem>;
}

/** How many of each kind were recalled, or null when nothing was. */
export function recallCounts(
  recall: Recall,
): { readonly notes: number; readonly threads: number; readonly items: number } | null {
  const counts = {
    notes: recall.notes.length,
    threads: recall.threads.length,
    items: recall.items?.length ?? 0,
  };
  return counts.notes + counts.threads + counts.items === 0 ? null : counts;
}

/** The note's place in the vault, from its absolute path: `memory/x.md`. */
export function vaultRelative(path: string): string {
  const marker = path.lastIndexOf("/My vault/");
  return marker >= 0 ? path.slice(marker + "/My vault/".length) : (path.split("/").at(-1) ?? path);
}

/** A first message's recall lands a moment after it is sent: ask again until then, a few times. */
export function shouldRefetch(input: {
  readonly messageCreatedAt: string;
  readonly fetchedAt: number | null;
  readonly attempts: number;
  readonly now: number;
}): boolean {
  if (input.attempts >= 4) return false;
  const created = Date.parse(input.messageCreatedAt);
  if (!Number.isFinite(created) || input.now - created > 2 * 60_000) return false;
  return input.fetchedAt === null || input.fetchedAt < created + 5_000;
}
