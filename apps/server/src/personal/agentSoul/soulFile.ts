// oxlint-disable effecttsgo/node-builtin-import -- plain git and file reads behind a never-throwing Promise API.
/**
 * Reads an agent's SOUL.md from the vault: the committed version is what agents run on, and the
 * working file only tells William an edit is pending. Every failure is a status, never a throw,
 * so a missing or oversized soul can't fail a turn.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { SOUL_SLUG_PATTERN } from "../agentRoles.ts";

/** Over this many characters the soul is not loaded; it should be a small core, not a manual. */
export const SOUL_CHAR_CAP = 10_000;
const GIT_TIMEOUT_MS = 3_000;
const MAX_HISTORY = 8;
const MAX_DIFF_CHARS = 6_000;

/** The vault the souls live in; `T3_PERSONAL_VAULT_DIR` points a dev server at a fixture. */
export const vaultDir = (): string =>
  process.env.T3_PERSONAL_VAULT_DIR?.trim() ||
  NodePath.join(NodeOS.homedir(), "Documents", "My vault");

export const soulPath = (slug: string): string => `agents/${slug}/SOUL.md`;

export type SoulStatus =
  /** Committed, a regular file, within the cap: this is what the agent gets. */
  | "ok"
  /** No such file committed or on disk. */
  | "missing"
  /** On disk but never committed (`git add -f`), so there is no version to run. */
  | "uncommitted"
  /** The committed entry or the working file is a symlink, which could point outside the vault. */
  | "symlink"
  | "over-cap"
  | "invalid-slug"
  /** git or the file could not be read. */
  | "unreadable";

export interface CommittedSoul {
  /** git blob id: the version the agent runs on. */
  readonly blob: string;
  readonly text: string;
  readonly chars: number;
}

export interface SoulRead {
  readonly slug: string;
  readonly path: string;
  readonly status: SoulStatus;
  /** Present when the committed version exists and is a regular file, even over the cap. */
  readonly committed?: CommittedSoul;
  /** The working file's size, when it differs from the committed version. */
  readonly pendingChars?: number;
}

const git = (cwd: string, args: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

/** The committed entry's mode and blob, or undefined when HEAD has no such file. */
const committedEntry = async (vault: string, path: string) => {
  // Trees never follow symlinks, so a symlinked `agents/` or slug folder simply has no entry.
  const line = (await git(vault, ["ls-tree", "-z", "HEAD", "--", path])).split("\0")[0] ?? "";
  const match = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(line);
  return match === null ? undefined : { mode: match[1]!, type: match[2]!, blob: match[3]! };
};

/** The working file: missing, a symlink (anywhere under the vault), or its text. */
const workingFile = async (
  vault: string,
  path: string,
): Promise<{ kind: "missing" } | { kind: "symlink" } | { kind: "file"; text: string }> => {
  const absolute = NodePath.join(vault, path);
  const stat = await NodeFSP.lstat(absolute).catch(() => undefined);
  if (stat === undefined) return { kind: "missing" };
  if (stat.isSymbolicLink()) return { kind: "symlink" };
  const [realVault, realFile] = await Promise.all([
    NodeFSP.realpath(vault),
    NodeFSP.realpath(absolute),
  ]);
  if (!realFile.startsWith(realVault + NodePath.sep) || !stat.isFile()) return { kind: "symlink" };
  return { kind: "file", text: await NodeFSP.readFile(absolute, "utf8") };
};

/** Slugs with a committed `agents/<slug>/SOUL.md`, in name order; empty when git can't say. */
export async function committedSoulSlugs(vault = vaultDir()): Promise<ReadonlyArray<string>> {
  const names = await git(vault, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    "HEAD",
    "--",
    "agents",
  ]).catch(() => "");
  return names
    .split("\0")
    .flatMap((name) => /^agents\/([^/]+)\/SOUL\.md$/.exec(name)?.[1] ?? [])
    .filter((slug) => SOUL_SLUG_PATTERN.test(slug))
    .toSorted();
}

export const readCommittedBlob = (vault: string, blob: string): Promise<string> =>
  git(vault, ["cat-file", "blob", blob]);

/** Reads the soul the agent should run on now; never throws. */
export async function readSoul(slug: string, vault = vaultDir()): Promise<SoulRead> {
  const path = soulPath(slug);
  if (!SOUL_SLUG_PATTERN.test(slug)) return { slug, path, status: "invalid-slug" };
  try {
    const [entry, working] = await Promise.all([
      committedEntry(vault, path),
      workingFile(vault, path),
    ]);
    if (entry === undefined) {
      if (working.kind === "symlink") return { slug, path, status: "symlink" };
      return working.kind === "file"
        ? { slug, path, status: "uncommitted", pendingChars: working.text.length }
        : { slug, path, status: "missing" };
    }
    if (entry.mode === "120000" || entry.type !== "blob") return { slug, path, status: "symlink" };
    const text = await readCommittedBlob(vault, entry.blob);
    const committed = { blob: entry.blob, text, chars: text.length };
    const pending =
      working.kind === "file" && working.text !== text ? { pendingChars: working.text.length } : {};
    if (working.kind === "symlink") return { slug, path, status: "symlink", committed };
    return {
      slug,
      path,
      status: text.length > SOUL_CHAR_CAP ? "over-cap" : "ok",
      committed,
      ...pending,
    };
  } catch {
    return { slug, path, status: "unreadable" };
  }
}

/**
 * What the agent's instructions carry: the soul itself, or one line saying why it is missing, so
 * the agent can read it by hand instead of silently running without it.
 */
export function soulBlock(
  read: SoulRead,
  blob = read.committed?.blob,
  text = read.committed?.text,
) {
  const attributes = `path="${read.path}"${blob === undefined ? "" : ` version="${blob.slice(0, 12)}"`}`;
  if (read.status === "ok" && text !== undefined) {
    return `<agent_soul ${attributes}>\nThis is your SOUL.md: who you are, your job and your boundaries. You and William both edit it in the vault; a committed change reaches you after your next compaction or fresh start.\n\n${text.trim()}\n</agent_soul>`;
  }
  return `<agent_soul ${attributes} status="${read.status}">Your SOUL.md was not loaded (${statusReason(read)}). Read ${NodePath.join(vaultDir(), read.path)} before acting.</agent_soul>`;
}

export function statusReason(read: SoulRead): string {
  switch (read.status) {
    case "ok":
      return "loaded";
    case "missing":
      return "no such file";
    case "uncommitted":
      return "it has never been committed";
    case "symlink":
      return "it is a symlink";
    case "over-cap":
      return `${read.committed?.chars ?? "?"} characters, over the ${SOUL_CHAR_CAP} cap`;
    case "invalid-slug":
      return "its slug is not a plain folder name";
    case "unreadable":
      return "git or the file could not be read";
  }
}

export interface SoulCommit {
  readonly sha: string;
  readonly date: string;
  readonly author: string;
  readonly subject: string;
  readonly diff: string;
}

const truncate = (text: string) =>
  text.length <= MAX_DIFF_CHARS ? text : `${text.slice(0, MAX_DIFF_CHARS)}\n… (diff cut)`;

/** The file's recent commits with their diffs, and the uncommitted diff; empty on any failure. */
export async function soulHistory(
  slug: string,
  vault = vaultDir(),
): Promise<{ commits: ReadonlyArray<SoulCommit>; uncommitted: string }> {
  if (!SOUL_SLUG_PATTERN.test(slug)) return { commits: [], uncommitted: "" };
  const path = soulPath(slug);
  const [log, uncommitted] = await Promise.all([
    git(vault, [
      "log",
      `-n${MAX_HISTORY}`,
      "--format=%x1e%H%x1f%cI%x1f%an%x1f%s%x1f",
      "-p",
      "--no-color",
      "--",
      path,
    ]).catch(() => ""),
    git(vault, ["diff", "--no-color", "HEAD", "--", path]).catch(() => ""),
  ]);
  const commits = log
    .split("\x1e")
    .filter((chunk) => chunk.trim() !== "")
    .map((chunk) => {
      const [sha = "", date = "", author = "", subject = "", diff = ""] = chunk.split("\x1f");
      return { sha, date, author, subject, diff: truncate(diff.trim()) };
    });
  return { commits, uncommitted: truncate(uncommitted.trim()) };
}
