// oxlint-disable effecttsgo/node-builtin-import -- runs footprint.ts against a throwaway git repo on disk.
// Runs footprint.ts in a throwaway git repo whose origin/main is the first commit, so each case
// controls exactly which upstream files changed and what the budget and README say.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "footprint.ts");
const repos: string[] = [];

const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(command, args, { cwd, encoding: "utf8" });

const write = (repo: string, path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, path), text);
};

const readme = (features: Record<string, ReadonlyArray<string>>) =>
  `# Fork\n\n## Features\n\n${Object.entries(features)
    .map(
      ([name, files]) =>
        `### \`${name}\`\n\nWhat it does.\n\nFiles: ${files.map((f) => `\`${f}\``).join(", ")}\n`,
    )
    .join("\n")}\n## Maintenance budget\n`;

// One upstream core file and one translation catalog exist at origin/main.
const makeRepo = () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "footprint-"));
  repos.push(repo);
  run(repo, "git", ["init", "-q", "-b", "main"]);
  write(repo, "packages/contracts/src/a.ts", "export const a = 1;\n");
  write(repo, "apps/web/src/i18n/translations/en.json", "{}\n");
  run(repo, "git", ["add", "."]);
  run(repo, "git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
  run(repo, "git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  NodeFS.mkdirSync(NodePath.join(repo, "scripts/personal"), { recursive: true });
  NodeFS.copyFileSync(script, NodePath.join(repo, "scripts/personal/footprint.ts"));
  return repo;
};

const check = (
  repo: string,
  files: Record<string, { lines: number; feature: string; why?: string }>,
  features: Record<string, ReadonlyArray<string>>,
) => {
  write(
    repo,
    "scripts/personal/footprint-budget.json",
    JSON.stringify({
      forkOnly: [],
      forbidden: ["apps/web/src/i18n/translations/*.json"],
      core: ["packages/contracts/**"],
      files,
    }),
  );
  write(repo, "apps/web/src/personal/README.md", readme(features));
  const result = run(repo, "node", ["scripts/personal/footprint.ts"]);
  return { status: result.status, stderr: result.stderr };
};

afterEach(() => {
  for (const repo of repos.splice(0)) NodeFS.rmSync(repo, { recursive: true, force: true });
});

describe("footprint", () => {
  it("passes a core edit that gives its reason", () => {
    const repo = makeRepo();
    write(repo, "packages/contracts/src/a.ts", "export const a = 2;\n");
    const result = check(
      repo,
      { "packages/contracts/src/a.ts": { lines: 2, feature: "items", why: "The wire needs it." } },
      { items: ["packages/contracts/src/a.ts"] },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails a core entry with an empty why", () => {
    const repo = makeRepo();
    write(repo, "packages/contracts/src/a.ts", "export const a = 2;\n");
    const result = check(
      repo,
      { "packages/contracts/src/a.ts": { lines: 2, feature: "items", why: " " } },
      { items: ["packages/contracts/src/a.ts"] },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("core path with no reason");
  });

  it("fails a budget feature missing from the README", () => {
    const repo = makeRepo();
    write(repo, "packages/contracts/src/a.ts", "export const a = 2;\n");
    const result = check(
      repo,
      { "packages/contracts/src/a.ts": { lines: 2, feature: "items", why: "The wire needs it." } },
      { other: ["scripts/personal/footprint.ts"] },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("feature `items` has no entry");
  });

  it("fails a README feature that lists no files", () => {
    const repo = makeRepo();
    const result = check(repo, {}, { empty: [] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("feature `empty` lists no files");
  });

  it("fails a translation edit even with a budget entry", () => {
    const repo = makeRepo();
    write(repo, "apps/web/src/i18n/translations/en.json", '{ "a": "b" }\n');
    const result = check(
      repo,
      {
        "apps/web/src/i18n/translations/en.json": { lines: 2, feature: "items", why: "Strings." },
      },
      { items: ["apps/web/src/i18n/translations/en.json"] },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("forbidden");
  });

  it("measures a pending upstream merge from the merged base", () => {
    const repo = makeRepo();
    const commit = (message: string) =>
      run(repo, "git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", message]);
    run(repo, "git", ["checkout", "-qb", "upstream"]);
    write(repo, "packages/contracts/src/a.ts", "export const a = 3;\n");
    commit("upstream change");
    run(repo, "git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    run(repo, "git", ["checkout", "-q", "main"]);
    run(repo, "git", ["commit", "-q", "--allow-empty", "-m", "fork"]);
    expect(run(repo, "git", ["merge", "--no-commit", "--no-ff", "origin/main"]).status).toBe(0);
    const result = check(repo, {}, { other: ["scripts/personal/footprint.ts"] });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
