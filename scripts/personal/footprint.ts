#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A pre-commit check; synchronous git calls keep it under a second.
// Measures the fork's upstream footprint: every line this fork changes in a file upstream owns is
// a future rebase conflict. Fork features live in `personal/` folders and reach upstream files only
// through small hooks (apps/web/src/personal/README.md, "Maintenance budget"). This script holds
// each upstream file to the allowance in footprint-budget.json.
//
//   node scripts/personal/footprint.ts            merge base with origin/main vs the working tree
//   node scripts/personal/footprint.ts --staged   ... vs the index (the pre-commit hook)
//   node scripts/personal/footprint.ts --json     machine-readable report
//   node scripts/personal/footprint.ts --base <ref>
//   node scripts/personal/footprint.ts --tighten  lower every allowance to today's actual
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface Exception {
  readonly lines: number;
  readonly note: string;
}
interface Budget {
  readonly about?: string;
  readonly forkOnly: ReadonlyArray<string>;
  readonly forbidden: ReadonlyArray<string>;
  readonly exceptions: Record<string, Exception>;
  readonly files: Record<string, number>;
}
interface Change {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
  readonly lines: number;
  readonly allowance: number | null;
  readonly forbidden: boolean;
  readonly problem: string | null;
}

const root = NodePath.resolve(import.meta.dirname, "../..");
const budgetPath = NodePath.join(import.meta.dirname, "footprint-budget.json");

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const baseIndex = args.indexOf("--base");
const baseRef = baseIndex >= 0 ? args[baseIndex + 1] : "origin/main";
const staged = flag("--staged");
const json = flag("--json");
const tighten = flag("--tighten");
if (baseIndex >= 0 && !baseRef) {
  console.error("--base needs a ref");
  process.exit(2);
}

const git = (gitArgs: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", gitArgs, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: result.status === 0, out: result.stdout ?? "", err: result.stderr ?? "" };
};

const mergeBase = git(["merge-base", "HEAD", baseRef!]);
if (!mergeBase.ok) {
  // A clone without the default upstream ref cannot measure anything; don't block its commits.
  console.error(`footprint: no merge base with ${baseRef} (${mergeBase.err.trim()})`);
  process.exit(baseIndex >= 0 ? 2 : 0);
}
const base = mergeBase.out.trim();

const budget = JSON.parse(NodeFS.readFileSync(budgetPath, "utf8")) as Budget;
const matches = (path: string, globs: ReadonlyArray<string>) =>
  globs.some((glob) => NodePath.posix.matchesGlob(path, glob));
const isForkOnly = (path: string) =>
  path.split("/").includes("personal") || matches(path, budget.forkOnly);

// --no-renames: a moved upstream file is a delete plus an add, which is what a rebase sees.
const numstat = git(["diff", "--numstat", "--no-renames", ...(staged ? ["--cached"] : []), base]);
if (!numstat.ok) {
  console.error(`footprint: git diff failed\n${numstat.err}`);
  process.exit(2);
}
const counts = new Map<string, { added: number; deleted: number }>();
for (const line of numstat.out.split("\n")) {
  if (!line) continue;
  const [added, deleted, path] = line.split("\t");
  // Binary files report "-": the file counts, its lines don't.
  counts.set(path!, { added: Number(added) || 0, deleted: Number(deleted) || 0 });
}
if (!staged) {
  const untracked = git(["ls-files", "--others", "--exclude-standard"]);
  for (const path of untracked.out.split("\n")) {
    if (!path || isForkOnly(path)) continue;
    const text = NodeFS.readFileSync(NodePath.join(root, path), "utf8");
    counts.set(path, {
      added: text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
      deleted: 0,
    });
  }
}

const changes: Change[] = [];
for (const [path, { added, deleted }] of counts) {
  if (isForkOnly(path)) continue;
  const lines = added + deleted;
  const forbidden = matches(path, budget.forbidden);
  const allowance = forbidden
    ? (budget.exceptions[path]?.lines ?? null)
    : (budget.files[path] ?? null);
  let problem: string | null = null;
  if (forbidden && allowance === null) problem = "forbidden path, newly touched";
  else if (allowance === null) problem = "upstream file with no budget entry";
  else if (lines > allowance) problem = `over budget by ${lines - allowance}`;
  changes.push({ path, added, deleted, lines, allowance, forbidden, problem });
}
changes.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
const failures = changes.filter((change) => change.problem !== null);
const totals = {
  files: changes.length,
  added: changes.reduce((sum, c) => sum + c.added, 0),
  deleted: changes.reduce((sum, c) => sum + c.deleted, 0),
  lines: changes.reduce((sum, c) => sum + c.lines, 0),
};

if (tighten) {
  const actual = new Map(changes.map((change) => [change.path, change.lines]));
  const lower = (path: string, allowance: number) => Math.min(allowance, actual.get(path) ?? 0);
  const files = Object.fromEntries(
    Object.entries(budget.files)
      .filter(([path]) => actual.has(path))
      .map(([path, allowance]) => [path, lower(path, allowance)]),
  );
  const exceptions = Object.fromEntries(
    Object.entries(budget.exceptions)
      .filter(([path]) => actual.has(path))
      .map(([path, entry]) => [path, { ...entry, lines: lower(path, entry.lines) }]),
  );
  const next = { ...budget, exceptions, files };
  NodeFS.writeFileSync(budgetPath, `${JSON.stringify(next, null, 2)}\n`);
  const before =
    Object.values(budget.files).reduce((s, n) => s + n, 0) +
    Object.values(budget.exceptions).reduce((s, e) => s + e.lines, 0);
  const after =
    Object.values(files).reduce((s, n) => s + n, 0) +
    Object.values(exceptions).reduce((s, e) => s + e.lines, 0);
  console.error(
    `footprint: budget tightened from ${before} to ${after} lines; commit footprint-budget.json`,
  );
}

if (json) {
  console.log(
    JSON.stringify(
      { base: baseRef, mergeBase: base, staged, ok: failures.length === 0, totals, files: changes },
      null,
      2,
    ),
  );
} else if (failures.length === 0) {
  if (!staged) {
    console.log(`Upstream footprint vs ${baseRef} (${base.slice(0, 10)})`);
    console.log(
      `${"lines".padStart(5)}${"+".padStart(6)}${"-".padStart(6)}${"budget".padStart(8)}  file`,
    );
    for (const c of changes) {
      const row = [c.lines, c.added, c.deleted, c.allowance ?? "-"].map((n, i) =>
        String(n).padStart([5, 6, 6, 8][i]!),
      );
      console.log(`${row.join("")}  ${c.path}${c.forbidden ? "  (known exception)" : ""}`);
    }
    console.log(`${totals.lines} lines across ${totals.files} upstream files. Within budget.`);
  }
} else {
  console.error("Upstream footprint check failed. Each line below is a future rebase conflict:\n");
  for (const c of failures) {
    const budgetText = c.allowance === null ? "no budget" : `budget ${c.allowance}`;
    console.error(`  ${c.path}: ${c.lines} lines changed, ${budgetText} (${c.problem})`);
  }
  console.error(`
Move the logic into a personal/ folder and reach it from the upstream file with a one- or
two-line hook. If the change truly belongs in that file, raise its entry in
scripts/personal/footprint-budget.json in the same commit and say why in the commit message.
Never add packages/contracts or translation catalogs to the budget.
See "Maintenance budget" in apps/web/src/personal/README.md.`);
}
if (failures.length > 0) process.exitCode = 1;
