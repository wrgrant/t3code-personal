import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import type * as CodexClient from "effect-codex-app-server/client";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  type ClaudeContextUsage,
  claudeInitServers,
  estimateServerSize,
  needsMeasuring,
  readThreadToolsProfile,
  recordSeenServers,
  recordSizes,
  type ReportedServer,
  serverId,
  type ServerSize,
  sizesFromContextUsage,
  type ToolDefinition,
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
    yield* Effect.zipWith(contextUsage, DateTime.now, (usage, at) =>
      recordSizes(sizesFromContextUsage(usage, DateTime.formatIso(at))),
    ).pipe(Effect.ignore, Effect.forkDetach);
  });
}

/**
 * Every server a Codex `config/read` defined, stdio and HTTP alike, by the stdio-name list the
 * adapter derived from that same read and passes on to `codexNativeBlockConfig`.
 */
const codexConfigServerNames = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();
/** Every name any config read defined; a server Codex runs outside these is a plugin's or app's. */
const everCodexConfigServers = new Set<string>();

/**
 * Codex: called where the adapter reads its config's servers. Records every config-defined
 * server as switchable (`mcp_servers.<name>.enabled` works for HTTP servers too) and remembers
 * them for this read's stdio list. Returns that list unchanged.
 */
export function withCodexConfigServers(
  mcpServers: object,
  stdioNames: ReadonlyArray<string>,
): ReadonlyArray<string> {
  // Codex splits config override keys on every dot, so a dotted name can't take a key.
  const names = Object.keys(mcpServers).filter((name) => !name.includes("."));
  codexConfigServerNames.set(stdioNames, new Set(names));
  for (const name of names) everCodexConfigServers.add(name);
  recordSeenServers(
    "codex",
    names.map((name) => ({ name, unswitchable: false })),
  );
  return stdioNames;
}

/** Codex: `withCodexConfigServers` for the adapter's `{ stdio, all }` names. Returns them unchanged. */
export function withCodexConfigServerNames<Names extends { readonly stdio: ReadonlyArray<string> }>(
  mcpServers: object,
  names: Names,
): Names {
  withCodexConfigServers(mcpServers, names.stdio);
  return names;
}

/**
 * Codex: per-thread config keys for the servers its config defines. A key for a server Codex
 * does not define fails its config ("invalid transport"), so others are left out.
 */
export function codexNativeBlockConfig(
  tools: McpProviderSessionTools,
  stdioMcpServers: ReadonlyArray<string> | undefined,
): Record<string, false | Array<string>> {
  const known =
    (stdioMcpServers === undefined ? undefined : codexConfigServerNames.get(stdioMcpServers)) ??
    new Set(stdioMcpServers ?? []);
  return Object.fromEntries(
    Object.entries(tools.nativeBlocks?.codexConfig ?? {}).flatMap(([key, value]) =>
      known.has(key.split(".")[1] ?? "") ? [[key, value === false ? false : [...value]]] : [],
    ),
  );
}

/** One server in Codex's `mcpServerStatus/list` reply. */
export interface CodexServerStatus {
  readonly name: string;
  readonly pluginId?: string | null;
  readonly serverInfo?: { readonly description?: string | null } | null;
  readonly tools: Readonly<Record<string, ToolDefinition>>;
}

/**
 * What Codex's server list tells the profile: each server, unswitchable unless a config read
 * defined it (plugin and app servers, such as `codex_apps`), and an estimated size for each.
 */
export function codexStatusReport(
  data: ReadonlyArray<CodexServerStatus>,
  configNames: ReadonlySet<string>,
  measuredAt: string,
): {
  readonly servers: ReadonlyArray<ReportedServer>;
  readonly sizes: Readonly<Record<string, ServerSize>>;
} {
  const listed = data.filter((server) => Object.keys(server.tools).length > 0);
  return {
    servers: data.map((server) => ({
      name: server.name,
      unswitchable: !configNames.has(server.name),
    })),
    sizes: Object.fromEntries(
      listed.map((server) => [
        serverId(server.name),
        estimateServerSize(
          server.name,
          Object.values(server.tools),
          server.serverInfo?.description,
          measuredAt,
        ),
      ]),
    ),
  };
}

let lastCodexListAt = 0;

/**
 * Codex: when a server finishes starting and the profile has no size for it, lists every server
 * with its tools in the background (at most once a minute) and records them with estimated
 * sizes. Never fails and never holds up the session.
 */
export function recordCodexServerReady(
  server: {
    readonly name: string;
    readonly status?: string;
    readonly threadId?: string | null | undefined;
  },
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
): Effect.Effect<void> {
  const { name, threadId } = server;
  // Codex reports every startup status; only a ready server has a tool list to measure.
  if (threadId == null || (server.status !== undefined && server.status !== "ready")) {
    return Effect.void;
  }
  const list = client.request("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly" });
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const profile = readThreadToolsProfile();
    if (
      now - lastCodexListAt < MEASURE_SPACING_MS ||
      profile.sizes?.[serverId(name)] !== undefined
    ) {
      return;
    }
    lastCodexListAt = now;
    yield* list.pipe(
      Effect.flatMap((response) =>
        Effect.map(DateTime.now, (at) => {
          const report = codexStatusReport(
            response.data,
            everCodexConfigServers,
            DateTime.formatIso(at),
          );
          recordSeenServers("codex", report.servers);
          recordSizes(report.sizes);
        }),
      ),
      Effect.ignore,
      Effect.forkDetach,
    );
  });
}
