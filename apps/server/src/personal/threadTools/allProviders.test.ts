// oxlint-disable effecttsgo/node-builtin-import -- the providers' MCP files are plain files; tests write them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { CODEX_DIRECT_ONLY_T3_TOOL_SET } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as McpToolExposure from "../../mcp/McpToolExposure.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import { mcpFileServerNames, readProviderConfigServers } from "./providerConfigs.ts";
import {
  codexNativeBlockConfig,
  codexStatusReport,
  withCodexConfigServers,
} from "./providerHooks.ts";
import { THREAD_TOOLS_NAME } from "./toolkit.ts";
import {
  CHARS_PER_TOKEN,
  configureThreadToolsStore,
  defaultToolRows,
  estimateServerSize,
  lockedBy,
  nativeServerRows,
  needsMeasuring,
  readThreadToolsProfile,
  requestedSwitches,
  resolveNativeBlocks,
  type ThreadToolsProfile,
  withDefaultSwitches,
  withProviderConfigServers,
  withSizes,
} from "./threadTools.ts";

const AT = "2026-12-08T00:00:00.000Z";

const searchTool = {
  name: "search",
  description: "Search the shared notes by keyword and return matching titles.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", description: "Words to look for." } },
    required: ["query"],
  },
};

describe("sizes for every provider", () => {
  it("estimates a server's tokens from its tool definitions", () => {
    const size = estimateServerSize("notes", [searchTool, { name: "list" }], "Team notes.", AT);
    const definitions = JSON.stringify([
      searchTool,
      { name: "list", description: "", inputSchema: {} },
    ]);
    assert.strictEqual(
      size.tokens,
      Math.ceil(definitions.length / CHARS_PER_TOKEN) + Math.ceil(11 / CHARS_PER_TOKEN),
    );
    assert.strictEqual(size.tools, 2);
    assert.strictEqual(size.estimated, true);
    // Up front: Codex's one deferred-namespace line for the server.
    assert.strictEqual(
      size.upfront,
      Math.ceil("- mcp__notes: Team notes.".length / CHARS_PER_TOKEN),
    );
  });

  it("lands within a tenth of Claude's count on the calibration server", () => {
    // T3's own advertised definitions serialize to 65,285 bytes; Claude counted 27,463 tokens.
    const estimate = Math.ceil(65_285 / CHARS_PER_TOKEN);
    assert.isAtMost(Math.abs(estimate - 27_463) / 27_463, 0.1);
  });

  it("keeps Claude's count over an estimate, and asks Claude to replace an estimate", () => {
    const measured = { tokens: 900, upfront: 40, tools: 3, measuredAt: AT };
    const estimate = { tokens: 1200, upfront: 20, tools: 3, measuredAt: AT, estimated: true };
    const profile: ThreadToolsProfile = { defaults: {}, seen: {}, sizes: { notes: measured } };
    assert.strictEqual(withSizes(profile, { notes: estimate }), profile);
    assert.deepStrictEqual(withSizes(profile, { other: estimate }).sizes?.other, estimate);
    const estimated = withSizes({ defaults: {}, seen: {} }, { notes: estimate });
    assert.deepStrictEqual(withSizes(estimated, { notes: measured }).sizes?.notes, measured);
    assert.isTrue(needsMeasuring(estimated, [{ name: "notes", tools: ["a", "b", "c"] }]));
  });

  it("reads Codex's server list: config servers switchable, plugin and app servers not", () => {
    const report = codexStatusReport(
      [
        { name: "notes", tools: { search: searchTool }, serverInfo: { description: "Notes." } },
        { name: "codex_apps", pluginId: null, tools: { inbox_search: { name: "inbox_search" } } },
        { name: "starting", tools: {} },
      ],
      new Set(["notes", "starting"]),
      AT,
    );
    assert.deepStrictEqual(report.servers, [
      { name: "notes", unswitchable: false },
      { name: "codex_apps", unswitchable: true },
      { name: "starting", unswitchable: false },
    ]);
    assert.deepStrictEqual(Object.keys(report.sizes), ["notes", "codex_apps"]);
    assert.strictEqual(report.sizes.notes?.estimated, true);
  });
});

describe("servers T3 can't switch off", () => {
  it("sends Codex keys for its HTTP config servers too, never for one it doesn't define", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-"));
    try {
      configureThreadToolsStore(dir);
      const stdio = withCodexConfigServers(
        { notes: { url: "https://notes.example/mcp" }, garage: { command: "node" } },
        ["garage"],
      );
      assert.deepStrictEqual(stdio, ["garage"]);
      const tools = {
        ...agentTools([], []),
        nativeBlocks: {
          claudeDeny: [],
          codexConfig: {
            "mcp_servers.notes.enabled": false,
            "mcp_servers.garage.disabled_tools": ["find"],
            "mcp_servers.gone.enabled": false,
          },
        },
      } as const;
      assert.deepStrictEqual(codexNativeBlockConfig(tools, stdio), {
        "mcp_servers.notes.enabled": false,
        "mcp_servers.garage.disabled_tools": ["find"],
      });
      // A list from another read falls back to its own stdio names.
      assert.deepStrictEqual(codexNativeBlockConfig(tools, ["garage"]), {
        "mcp_servers.garage.disabled_tools": ["find"],
      });
      // Both config servers are recorded as Codex's and switchable.
      assert.deepStrictEqual(readThreadToolsProfile().seen.notes, { names: { codex: "notes" } });
    } finally {
      configureThreadToolsStore(undefined);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  const locked: ThreadToolsProfile = {
    defaults: { docs: "off", gmail: "off" },
    seen: {
      docs: { names: { cursor: "docs" }, unswitchable: ["cursor"] },
      // Claude can switch it off, so it is no locked row even though Antigravity can't.
      gmail: {
        names: { claude: "gmail", antigravity: "gmail" },
        unswitchable: ["antigravity"],
      },
      codex_apps: { names: { codex: "codex_apps" }, unswitchable: ["codex"] },
    },
  };

  it("lists a server set in a provider's own config as on, with the reason", () => {
    assert.deepStrictEqual(lockedBy(locked, "docs"), ["cursor"]);
    assert.deepStrictEqual(lockedBy(locked, "gmail"), []);
    const rows = nativeServerRows(locked, { mcpServers: { docs: false } }, []);
    const docs = rows.find((row) => row.name === "docs");
    assert.deepStrictEqual(docs, {
      name: "docs",
      summary: "Set in Cursor's config; can't switch off here",
      definedBy: "settings",
      settingsEnabled: true,
      enabled: true,
    });
    assert.strictEqual(
      rows.find((row) => row.name === "codex_apps")?.summary,
      "Set in Codex's config; can't switch off here",
    );
    assert.strictEqual(rows.find((row) => row.name === "gmail")?.enabled, false);
    const defaults = defaultToolRows(locked);
    assert.deepStrictEqual(defaults.find((row) => row.id === "docs")?.locked, ["cursor"]);
    assert.isTrue(defaults.find((row) => row.id === "docs")?.on);
  });

  it("never blocks or defaults off a locked server, and refuses to switch it", () => {
    const blocks = resolveNativeBlocks(locked, { mcpServers: { docs: false } });
    assert.notInclude(blocks.claudeDeny, "mcp__docs");
    assert.include(blocks.claudeDeny, "mcp__gmail");
    assert.deepStrictEqual(withDefaultSwitches(locked, undefined)?.mcpServers, { gmail: false });
    assert.strictEqual(
      requestedSwitches(locked, [], { servers: { docs: false } }),
      "Docs is set in Cursor's config, so T3 can't switch it here.",
    );
    assert.deepStrictEqual(requestedSwitches(locked, [], { servers: { gmail: true } }), {
      gmail: true,
    });
  });

  it("follows a provider's file: new servers locked, removed ones forgotten", () => {
    const next = withProviderConfigServers(locked, "cursor", ["wiki"]);
    assert.isUndefined(next.seen.docs);
    assert.deepStrictEqual(next.seen.wiki, { names: { cursor: "wiki" }, unswitchable: ["cursor"] });
    const shared = withProviderConfigServers(locked, "antigravity", []);
    assert.deepStrictEqual(shared.seen.gmail, { names: { claude: "gmail" } });
    assert.strictEqual(withProviderConfigServers(locked, "gemini", []), locked);
  });

  it("reads Cursor's, Antigravity's and Gemini CLI's MCP files", () => {
    assert.deepStrictEqual(
      mcpFileServerNames(`{
        // comments and trailing commas, as Cursor allows
        "mcpServers": { "docs": { "url": "https://docs.example/mcp" }, "old": { "disabled": true }, },
      }`),
      ["docs"],
    );
    assert.deepStrictEqual(mcpFileServerNames("not json"), []);
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-home-"));
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-state-"));
    try {
      const write = (file: string, servers: Record<string, unknown>) => {
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        NodeFS.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
      };
      write(NodePath.join(home, ".cursor", "mcp.json"), { docs: { command: "docs-mcp" } });
      write(NodePath.join(state, "providers", "antigravity", "a1", "config", "mcp_config.json"), {
        wiki: { serverUrl: "https://wiki.example/mcp" },
      });
      write(NodePath.join(home, ".gemini", "settings.json"), { tracker: { command: "tracker" } });
      assert.deepStrictEqual(readProviderConfigServers({ home, stateDir: state }), [
        { provider: "cursor", names: ["docs"] },
        { provider: "antigravity", names: ["wiki"] },
        { provider: "gemini", names: ["tracker"] },
      ]);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("the off line reaches every provider", () => {
  it("lists thread_tools up front where T3 defers its tools", () => {
    const exposure = McpToolExposure.make(
      () => [],
      () => Effect.void,
    );
    // Antigravity (proxy) and Copilot-style ACP sessions list only a core set before searching.
    assert.isTrue(exposure.isListed("session", THREAD_TOOLS_NAME, "deferred-proxy"));
    assert.isTrue(exposure.isListed("session", THREAD_TOOLS_NAME, "deferred"));
    // Codex defers MCP tools itself; the direct registration keeps thread_tools out of that.
    assert.isTrue(CODEX_DIRECT_ONLY_T3_TOOL_SET.has(THREAD_TOOLS_NAME));
  });
});
