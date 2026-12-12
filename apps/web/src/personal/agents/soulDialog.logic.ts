import type { SoulStatus } from "./agentRolesStore";

/** `GET /api/personal/agent-soul` (apps/server/src/personal/agentSoul/AgentSoul.ts `describeSoul`). */
export type SoulDescription =
  | { readonly threadId: string; readonly slug: null }
  | {
      readonly threadId: string;
      readonly slug: string;
      readonly vaultDir: string;
      readonly path: string;
      readonly absolutePath: string;
      readonly status: SoulStatus;
      readonly reason: string;
      readonly cap: number;
      readonly committedChars: number | null;
      readonly pendingChars: number | null;
      readonly committedBlob: string | null;
      readonly applied: "unknown" | "not-loaded" | "applied" | "pending";
      readonly appliedBlob: string | null;
      readonly appliedAt: string | null;
      readonly commits: ReadonlyArray<SoulCommit>;
      readonly uncommitted: string;
    };

export interface SoulCommit {
  readonly sha: string;
  readonly date: string;
  readonly author: string;
  readonly subject: string;
  readonly diff: string;
}

export type MappedSoul = Extract<SoulDescription, { slug: string }>;

/** What the agent runs on right now, in the four cases the dialog tells apart. */
export type SoulState =
  /** The file can't be served: the agent gets a one-line notice naming the problem. */
  | { readonly kind: "not-loaded"; readonly reason: string }
  /** The agent runs on the latest commit. */
  | { readonly kind: "applied" }
  /** A newer commit waits for the agent's next compaction or fresh start. */
  | { readonly kind: "pending" }
  /** Nothing is pinned yet, or the pin is a notice from a broken file: it loads on the next turn. */
  | { readonly kind: "unknown" };

export function soulState(soul: MappedSoul): SoulState {
  if (soul.status !== "ok") return { kind: "not-loaded", reason: soul.reason };
  if (soul.applied === "applied") return { kind: "applied" };
  if (soul.applied === "pending") return { kind: "pending" };
  return { kind: "unknown" };
}

/** True when the working file differs from what's committed, so an edit isn't served yet. */
export const hasUncommittedEdits = (soul: MappedSoul): boolean =>
  soul.uncommitted !== "" || (soul.status === "uncommitted" && soul.pendingChars !== null);

/** The size the dialog measures against the cap: the committed text, else the working file. */
export const soulSize = (soul: MappedSoul): number | null =>
  soul.committedChars ?? soul.pendingChars;

/** `obsidian://open` for the file, by the vault's folder name (Obsidian's vault id). */
export function obsidianUrl(vaultDir: string, path: string): string {
  const vault = vaultDir.replace(/\/+$/, "").split("/").pop() ?? "";
  return `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(path)}`;
}

export type DiffLineKind = "add" | "remove" | "hunk" | "meta" | "context";

/** One unified-diff line's kind, for colouring. */
export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "remove";
  if (line.startsWith("@@")) return "hunk";
  if (/^(diff |index |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) {
    return "meta";
  }
  return "context";
}

/** The diff's lines without git's file header, which only repeats the path. */
export const diffBody = (diff: string): ReadonlyArray<string> =>
  diff.split("\n").filter((line) => diffLineKind(line) !== "meta");

const titleSlug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The one agent without a soul whose title names this slug ("T3 Personal" for `t3-personal`), so
 * the shelf can offer a one-click attach; null when none or several could be meant.
 */
export function soulAttachTarget<T extends { readonly title: string; readonly hasSoul: boolean }>(
  slug: string,
  agents: ReadonlyArray<T>,
): T | null {
  const matches = agents.filter(
    (agent) => !agent.hasSoul && titleSlug(agent.title).startsWith(slug),
  );
  return matches.length === 1 ? matches[0]! : null;
}
