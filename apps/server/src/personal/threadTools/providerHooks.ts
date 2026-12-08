import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  type ClaudeContextUsage,
  claudeInitServers,
  needsMeasuring,
  readThreadToolsProfile,
  recordSeenServers,
  recordSizes,
  sizesFromContextUsage,
} from "./threadTools.ts";

export type { ClaudeContextUsage };

/** At most one count in flight, and none sooner than this after the last. */
const MEASURE_SPACING_MS = 60_000;
let lastMeasureAt = 0;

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

/**
 * Claude: remember the servers and tools its init frame reports, for the thread's switches, and
 * when one's size is unknown or its tools changed, ask Claude to count every server's tool
 * definitions in the background. Never fails and never holds up the session.
 */
export function recordClaudeInit<E>(
  init: {
    readonly mcp_servers?: ReadonlyArray<{ readonly name: string }>;
    readonly tools?: ReadonlyArray<string>;
  },
  query: { readonly contextUsage?: Effect.Effect<ClaudeContextUsage, E> },
): Effect.Effect<void> {
  const { contextUsage } = query;
  return Effect.gen(function* () {
    const reported = claudeInitServers(init.mcp_servers ?? [], init.tools ?? []);
    recordSeenServers("claude", reported);
    const now = yield* Clock.currentTimeMillis;
    if (
      contextUsage === undefined ||
      now - lastMeasureAt < MEASURE_SPACING_MS ||
      !needsMeasuring(readThreadToolsProfile(), reported)
    ) {
      return;
    }
    lastMeasureAt = now;
    yield* contextUsage.pipe(
      Effect.flatMap((usage) =>
        Effect.map(DateTime.now, (at) =>
          recordSizes(sizesFromContextUsage(usage, DateTime.formatIso(at))),
        ),
      ),
      Effect.ignore,
      Effect.forkDetach,
    );
  });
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
