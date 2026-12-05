import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

import { claudeInitServers, recordSeenServers } from "./threadTools.ts";

/**
 * Claude: the thread's blocks as deny rules in the flag-settings layer. A deny rule with no
 * argument removes the tool from the model's list, and `mcp__<server>` covers every tool of
 * that server. The settings go into the query's policy key, so a change reopens the query.
 */
export function withClaudeNativeBlocks<
  Overrides extends { readonly sdkSettings?: ClaudeSdkSettings },
>(overrides: Overrides, tools: McpProviderSessionTools | undefined): Overrides {
  const deny = tools?.nativeBlocks?.claudeDeny ?? [];
  if (deny.length === 0) return overrides;
  const settings = overrides.sdkSettings ?? {};
  return {
    ...overrides,
    sdkSettings: {
      ...settings,
      permissions: {
        ...settings.permissions,
        deny: [...new Set([...(settings.permissions?.deny ?? []), ...deny])],
      },
    },
  };
}

/** Claude: remember the servers and tools its init frame reports, for the thread's switches. */
export function recordClaudeInit(
  servers: ReadonlyArray<{ readonly name: string }> | undefined,
  tools: ReadonlyArray<string> | undefined,
): void {
  recordSeenServers("claude", claudeInitServers(servers ?? [], tools ?? []));
}

/**
 * Codex: per-thread config keys for the servers it reported (its stdio servers), and records
 * them. A key for a server Codex does not define would fail its config, so others are left out.
 */
export function codexNativeBlockConfig(
  tools: McpProviderSessionTools,
  stdioMcpServers: ReadonlyArray<string> | undefined,
): Record<string, false | Array<string>> {
  if (stdioMcpServers !== undefined) {
    recordSeenServers(
      "codex",
      stdioMcpServers.map((name) => ({ name })),
    );
  }
  const known = new Set(stdioMcpServers ?? []);
  return Object.fromEntries(
    Object.entries(tools.nativeBlocks?.codexConfig ?? {}).flatMap(([key, value]) =>
      known.has(key.split(".")[1] ?? "") ? [[key, value === false ? false : [...value]]] : [],
    ),
  );
}
