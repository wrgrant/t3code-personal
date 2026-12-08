/**
 * A thread's stored id is a uuid, `thread:project:<project>:<uuid>`, `mcp:<uuid>` or
 * `mcp:launch:<hash>`; callers often hold only the trailing uuid or hash. Work items store the
 * stored id so wakes find the thread. Plain functions, shared with the bare-node CLI.
 */

const PROJECT_SCOPED = /^thread:project:[^:]+:([^:]+)$/;
const LAUNCH = /^mcp:launch:([0-9a-f]{64})$/;
const MCP = /^mcp:([^:]+)$/;
const LAUNCH_HASH = /^[0-9a-f]{64}$/;
// Only plain uuids and hashes are matched by suffix: no LIKE wildcards, no colons.
const SUFFIX_SAFE = /^[0-9A-Za-z-]+$/;

export interface ThreadIdQuery {
  /** Ids to look up as they are, best first. */
  readonly exact: ReadonlyArray<string>;
  /** A uuid that may sit at the end of a `thread:project:<project>:<uuid>` id. */
  readonly projectScopedSuffix: string | null;
}

export const threadIdQuery = (input: string): ThreadIdQuery => {
  const id = input.trim();
  const tail =
    PROJECT_SCOPED.exec(id)?.[1] ?? LAUNCH.exec(id)?.[1] ?? MCP.exec(id)?.[1] ?? (id || null);
  if (tail === null) return { exact: [], projectScopedSuffix: null };
  const exact = [id, tail, `mcp:${tail}`];
  if (LAUNCH_HASH.test(tail)) exact.push(`mcp:launch:${tail}`);
  return {
    exact: [...new Set(exact)],
    projectScopedSuffix: SUFFIX_SAFE.test(tail) ? tail : null,
  };
};

/** The SQL LIKE pattern for a project-scoped id ending in `suffix` (already wildcard-free). */
export const projectScopedPattern = (suffix: string) => `thread:project:%:${suffix}`;

export type ThreadIdResolution =
  | { readonly ok: true; readonly threadId: string }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous"; readonly matches: string[] };

/**
 * Picks the stored id from the live threads a lookup found: the first exact candidate that
 * exists, else the one project-scoped id ending in the uuid.
 */
export const pickThreadId = (
  query: ThreadIdQuery,
  found: ReadonlyArray<string>,
): ThreadIdResolution => {
  const live = new Set(found);
  const exact = query.exact.find((id) => live.has(id));
  if (exact !== undefined) return { ok: true, threadId: exact };
  const suffix = query.projectScopedSuffix;
  const scoped =
    suffix === null
      ? []
      : [...live].filter((id) => id.startsWith("thread:project:") && id.endsWith(`:${suffix}`));
  if (scoped.length === 1) return { ok: true, threadId: scoped[0]! };
  return { ok: false, reason: scoped.length === 0 ? "not_found" : "ambiguous", matches: scoped };
};

/** The one SQL statement both the server and the CLI run against T3's thread projection. */
export const threadLookupSql = (exactCount: number, withSuffix: boolean) =>
  `SELECT thread_id AS threadId FROM orchestration_v2_projection_threads
   WHERE deleted_at IS NULL AND (thread_id IN (${Array.from({ length: exactCount }, () => "?").join(", ")})${
     withSuffix ? " OR thread_id LIKE ?" : ""
   })`;

export const threadLookupParams = (query: ThreadIdQuery): string[] => [
  ...query.exact,
  ...(query.projectScopedSuffix === null ? [] : [projectScopedPattern(query.projectScopedSuffix)]),
];
