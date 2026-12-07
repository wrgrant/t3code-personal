// @effect-diagnostics nodeBuiltinImport:off - the store is a plain file; the test reads it back.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { AgentToolsMcpServer } from "@t3tools/contracts";
import { agentTools, listAgentTools, resolveAgentTools } from "../../mcp/resolveAgentTools.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { codexNativeBlockConfig, withClaudeNativeBlocks } from "./providerHooks.ts";
import {
  claudeInitServers,
  claudeToolPrefixName,
  configureThreadToolsStore,
  defaultToolRows,
  followsDefault,
  nativeServerRows,
  readThreadToolsProfile,
  recordSeenServers,
  resolveNativeBlocks,
  serverId,
  serversUsedBy,
  type ThreadToolsProfile,
  withDefaultChanges,
  withKeptOn,
  withSeenServers,
  writeThreadToolsProfile,
} from "./threadTools.ts";
import { applySwitches } from "./toolkit.ts";

const profile: ThreadToolsProfile = {
  defaults: { garage: "off" },
  seen: {
    claude_ai_gmail: { names: { claude: "claude.ai Gmail" }, tools: ["search_threads"] },
    garage: { names: { claude: "garage", codex: "garage" }, tools: ["find", "delete"] },
    slack: { names: { claude: "slack" } },
  },
};

describe("thread tools", () => {
  it("names servers the way Claude and T3 need", () => {
    assert.strictEqual(claudeToolPrefixName("claude.ai Gmail"), "claude_ai_Gmail");
    assert.strictEqual(claudeToolPrefixName("chrome-devtools"), "chrome-devtools");
    assert.strictEqual(serverId("claude.ai Google Drive"), "claude_ai_google_drive");
    assert.strictEqual(serverId("9lives"), "s_9lives");
  });

  it("keeps opt-in servers off until a thread turns them on", () => {
    const none = resolveNativeBlocks(profile, undefined);
    assert.deepStrictEqual(none.claudeDeny, ["mcp__garage"]);
    assert.deepStrictEqual(none.codexConfig, { "mcp_servers.garage.enabled": false });

    const optedIn = resolveNativeBlocks(profile, { mcpServers: { garage: true } });
    assert.deepStrictEqual(optedIn.claudeDeny, []);
    assert.deepStrictEqual(optedIn.codexConfig, {});
  });

  it("turns a server or a single tool off for one thread", () => {
    const blocks = resolveNativeBlocks(profile, {
      mcpServers: { claude_ai_gmail: false, garage: true, "garage/delete": false },
    });
    assert.deepStrictEqual(blocks.claudeDeny, ["mcp__claude_ai_Gmail", "mcp__garage__delete"]);
    assert.deepStrictEqual(blocks.codexConfig, {
      "mcp_servers.garage.disabled_tools": ["delete"],
    });
  });

  it("never blocks T3's own tools unless the thread names them", () => {
    const keep = resolveNativeBlocks({ defaults: { "t3-code": "off" }, seen: {} }, undefined);
    assert.deepStrictEqual(keep.claudeDeny, []);
    const off = resolveNativeBlocks(profile, { mcpServers: { "t3-code": false } });
    assert.include(off.claudeDeny, "mcp__t3-code");
  });

  it("lists the provider's servers after T3's, with their defaults", () => {
    const t3Row: AgentToolsMcpServer = {
      name: "slack",
      summary: "https://slack.example",
      definedBy: "settings",
      settingsEnabled: true,
      enabled: true,
    };
    const rows = nativeServerRows(profile, { mcpServers: { claude_ai_gmail: false } }, [t3Row]);
    assert.deepStrictEqual(
      rows.map((row) => [row.name, row.settingsEnabled, row.enabled]),
      [
        ["slack", true, true],
        ["claude_ai_gmail", true, false],
        ["garage", false, false],
      ],
    );
    assert.strictEqual(rows[1]!.summary, "claude.ai Gmail · Claude");
    assert.strictEqual(rows[2]!.summary, "Claude, Codex");
  });

  it("learns servers and their tools from Claude's init frame", () => {
    const servers = claudeInitServers(
      [{ name: "claude.ai Gmail" }, { name: "t3-code" }],
      ["Read", "mcp__claude_ai_Gmail__get_thread", "mcp__t3-code__t3_thread_read"],
    );
    const next = withSeenServers(profile, "claude", servers);
    assert.deepStrictEqual(next.seen.claude_ai_gmail?.tools, ["get_thread", "search_threads"]);
    assert.isUndefined(next.seen["t3-code"]);
    assert.strictEqual(withSeenServers(next, "claude", servers), next);
  });

  it("puts Claude blocks in the flag settings' deny rules, keeping other settings", () => {
    const tools = {
      ...agentTools([], []),
      nativeBlocks: { claudeDeny: ["mcp__garage"], codexConfig: {} },
    };
    const merged = withClaudeNativeBlocks(
      { sdkSettings: { skillOverrides: { x: "off" as const }, permissions: { deny: ["Bash"] } } },
      tools,
    );
    assert.deepStrictEqual(merged.sdkSettings.permissions?.deny, ["Bash", "mcp__garage"]);
    assert.deepStrictEqual(merged.sdkSettings.skillOverrides, { x: "off" });
    const untouched: { allowedTools: Array<string>; sdkSettings?: { model?: string } } = {
      allowedTools: ["a"],
    };
    assert.strictEqual(withClaudeNativeBlocks(untouched, agentTools([], [])), untouched);
  });

  it("sends Codex only keys for servers its config defines", () => {
    const tools = {
      ...agentTools([], []),
      nativeBlocks: {
        claudeDeny: [],
        codexConfig: { "mcp_servers.garage.enabled": false, "mcp_servers.gone.enabled": false },
      },
    } as const;
    assert.deepStrictEqual(codexNativeBlockConfig(tools, ["garage"]), {
      "mcp_servers.garage.enabled": false,
    });
    assert.deepStrictEqual(codexNativeBlockConfig(tools, undefined), {});
  });

  it("stores the profile, and sessions and listings read it", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-"));
    try {
      configureThreadToolsStore(dir);
      writeThreadToolsProfile({ defaults: { garage: "off" }, seen: {} });
      recordSeenServers("claude", [{ name: "garage" }, { name: "slack" }]);
      assert.deepStrictEqual(Object.keys(readThreadToolsProfile().seen).toSorted(), [
        "garage",
        "slack",
      ]);

      const settings = DEFAULT_SERVER_SETTINGS;
      const tools = resolveAgentTools(settings, null, { mcpServers: { slack: false } });
      assert.deepStrictEqual(tools.nativeBlocks?.claudeDeny, ["mcp__garage", "mcp__slack"]);
      assert.notStrictEqual(tools.fingerprint, "");

      const listed = listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        providers: [],
      });
      assert.deepStrictEqual(
        listed.mcpServers.map((row) => [row.name, row.enabled]),
        [
          ["garage", false],
          ["slack", true],
        ],
      );
    } finally {
      configureThreadToolsStore(undefined);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops a switch that matches the default", () => {
    const rows = [
      { name: "garage", settingsEnabled: false },
      { name: "slack", settingsEnabled: true },
    ];
    const next = applySwitches(
      { mcpServers: { slack: false }, skills: { x: false } },
      rows,
      { garage: true, slack: true, "t3-code": false },
      { "garage/delete": false },
    );
    assert.deepStrictEqual(next, {
      skills: { x: false },
      mcpServers: { garage: true, "t3-code": false, "garage/delete": false },
    });
    assert.deepStrictEqual(
      applySwitches(
        next,
        rows,
        { garage: null, "t3-code": null },
        {
          "garage/delete": null,
        },
      ),
      { skills: { x: false } },
    );
  });

  describe("defaults", () => {
    const seenOnly: ThreadToolsProfile = {
      defaults: {},
      seen: {
        "chrome-devtools": {
          names: { claude: "chrome-devtools", codex: "chrome-devtools" },
          tools: ["click", "navigate_page", "take_screenshot"],
        },
        claude_ai_slack: { names: { claude: "claude.ai Slack" }, tools: ["slack_send_message"] },
        garage: { names: { claude: "garage" }, tools: ["find"] },
        retool: { names: { codex: "retool" } },
      },
    };

    it("lists every server with a readable name, providers, tool count and default", () => {
      const rows = defaultToolRows({ ...seenOnly, defaults: { garage: "off" } });
      assert.deepStrictEqual(
        rows.map((row) => [row.id, row.label, row.providers, row.toolCount, row.on, row.fixed]),
        [
          ["t3-code", "T3 Code", [], null, true, true],
          ["t3-code-direct", "T3 Code (direct)", [], null, true, true],
          ["chrome-devtools", "Chrome devtools", ["claude", "codex"], 3, true, false],
          ["garage", "Garage", ["claude"], 1, false, false],
          ["retool", "Retool", ["codex"], null, true, false],
          ["claude_ai_slack", "Slack", ["claude"], 1, true, false],
        ],
      );
    });

    it("writes defaults through the store, and a new thread's tools leave the off server out", () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-defaults-"));
      try {
        configureThreadToolsStore(dir);
        writeThreadToolsProfile(seenOnly);
        const off = withDefaultChanges(readThreadToolsProfile(), {
          "chrome-devtools": "off",
          retool: "off",
        });
        assert.isFalse(typeof off === "string");
        if (typeof off === "string") return;
        writeThreadToolsProfile(off);
        configureThreadToolsStore(dir); // A fresh read from disk, as a restarted server does.
        assert.deepStrictEqual(readThreadToolsProfile().defaults, {
          "chrome-devtools": "off",
          retool: "off",
        });

        // A new thread has no switches of its own.
        const fresh = resolveAgentTools(DEFAULT_SERVER_SETTINGS, null, undefined);
        assert.deepStrictEqual(fresh.nativeBlocks?.claudeDeny, [
          "mcp__chrome-devtools",
          "mcp__retool",
        ]);
        assert.deepStrictEqual(fresh.nativeBlocks?.codexConfig, {
          "mcp_servers.chrome-devtools.enabled": false,
          "mcp_servers.retool.enabled": false,
        });

        // Back on: the entry goes, and so do the blocks.
        const on = withDefaultChanges(readThreadToolsProfile(), {
          "chrome-devtools": "on",
          retool: "on",
        });
        if (typeof on === "string") throw new Error(on);
        writeThreadToolsProfile(on);
        assert.deepStrictEqual(readThreadToolsProfile().defaults, {});
        assert.isUndefined(
          resolveAgentTools(DEFAULT_SERVER_SETTINGS, null, undefined).nativeBlocks,
        );
      } finally {
        configureThreadToolsStore(undefined);
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses to default T3's own tools to off", () => {
      assert.isString(withDefaultChanges(seenOnly, { "t3-code": "off" }));
      assert.isString(withDefaultChanges(seenOnly, { "t3-code-direct": "off" }));
      const kept = withDefaultChanges(seenOnly, { "t3-code": "on" });
      assert.deepStrictEqual(typeof kept === "string" ? kept : kept.defaults, {});
    });

    it("finds the open threads that called a server's tools", () => {
      const used = serversUsedBy(seenOnly, [
        {
          threadId: "a",
          title: "Debug the site",
          toolNames: [
            "Read",
            "mcp__chrome-devtools__click",
            "mcp__claude_ai_Slack__slack_send_message",
          ],
        },
        { threadId: "b", title: "Codex run", toolNames: ["chrome-devtools.navigate_page"] },
        { threadId: "c", title: "Quiet", toolNames: ["Bash", "mcp__t3-code__t3_thread_read"] },
      ]);
      assert.deepStrictEqual(
        [...used].map(([id, users]) => [id, users.map((use) => use.threadId)]),
        [
          ["chrome-devtools", ["a", "b"]],
          ["claude_ai_slack", ["a"]],
        ],
      );
    });

    it("keeps a server on for a thread with its own switch, which then outlives the default", () => {
      const overrides = { mcpServers: { garage: true }, skills: { x: false } };
      assert.isTrue(followsDefault(overrides, "chrome-devtools"));
      const kept = withKeptOn(overrides, "chrome-devtools");
      assert.deepStrictEqual(kept, {
        mcpServers: { garage: true, "chrome-devtools": true },
        skills: { x: false },
      });
      assert.isFalse(followsDefault(kept, "chrome-devtools"));
      assert.deepStrictEqual(withKeptOn(undefined, "retool"), { mcpServers: { retool: true } });

      const offProfile = { ...seenOnly, defaults: { "chrome-devtools": "off" as const } };
      assert.deepStrictEqual(resolveNativeBlocks(offProfile, kept).claudeDeny, []);
      assert.deepStrictEqual(resolveNativeBlocks(offProfile, undefined).claudeDeny, [
        "mcp__chrome-devtools",
      ]);
    });
  });
});
