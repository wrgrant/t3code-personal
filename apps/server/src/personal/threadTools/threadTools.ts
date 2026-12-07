// @effect-diagnostics nodeBuiltinImport:off - a small synchronous JSON file read where sessions open.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { AgentToolsMcpServer, ThreadToolOverrides } from "@t3tools/contracts";

/**
 * Switches for the servers a provider loads itself (Claude's config and connectors, Codex's
 * config.toml). A thread's switches ride in `toolOverrides.mcpServers` as `<id>` or
 * `<id>/<tool>`; the profile file holds per-server defaults and the servers providers reported.
 */

export type NativeProvider = "claude" | "codex";

export interface SeenServer {
  /** The server's name as each provider reports it. */
  readonly names: Partial<Record<NativeProvider, string>>;
  /** Tool names (without the server prefix) seen in Claude sessions. */
  readonly tools?: ReadonlyArray<string>;
}

export interface ThreadToolsProfile {
  /** Per-server default; `"off"` keeps a server off until a thread turns it on. */
  readonly defaults: Readonly<Record<string, "on" | "off">>;
  readonly seen: Readonly<Record<string, SeenServer>>;
}

/** What a session needs to hide the provider's own servers and tools. */
export interface NativeToolBlocks {
  /** Claude deny rules: `mcp__<server>` or `mcp__<server>__<tool>`. */
  readonly claudeDeny: ReadonlyArray<string>;
  /** Codex per-thread config keys for servers Codex reported. */
  readonly codexConfig: Readonly<Record<string, false | ReadonlyArray<string>>>;
}

const EMPTY_PROFILE: ThreadToolsProfile = { defaults: {}, seen: {} };
/** T3's own servers: a thread keeps them unless it turns them off by name. */
const T3_SERVERS = new Set(["t3-code", "t3-code-direct"]);

/** A server's id: a valid MCP server name, so it can ride in T3's tool listing. */
export function serverId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  const named = /^[a-z]/.test(slug) ? slug : `s_${slug}`;
  return named.slice(0, 48);
}

/** The name Claude Code gives a server in tool names and permission rules. */
export function claudeToolPrefixName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return name.startsWith("claude.ai ")
    ? normalized.replace(/_+/g, "_").replace(/^_|_$/g, "")
    : normalized;
}

function switchFor(overrides: ThreadToolOverrides | undefined, key: string): boolean | undefined {
  const switches = overrides?.mcpServers;
  return switches !== undefined && Object.hasOwn(switches, key) ? switches[key] : undefined;
}

function defaultOn(profile: ThreadToolsProfile, id: string): boolean {
  return T3_SERVERS.has(id) || profile.defaults[id] !== "off";
}

function serverOn(
  profile: ThreadToolsProfile,
  overrides: ThreadToolOverrides | undefined,
  id: string,
): boolean {
  return switchFor(overrides, id) ?? defaultOn(profile, id);
}

/**
 * The provider-side blocks for one thread. `t3Servers` are the servers T3's settings define:
 * upstream already switches those, so only a provider's copy of the same name is blocked here.
 */
export function resolveNativeBlocks(
  profile: ThreadToolsProfile,
  overrides: ThreadToolOverrides | undefined,
): NativeToolBlocks {
  const claudeDeny = new Set<string>();
  const codexConfig: Record<string, false | ReadonlyArray<string>> = {};
  const ids = new Set([...Object.keys(profile.seen), ...Object.keys(profile.defaults)]);
  for (const id of T3_SERVERS) if (switchFor(overrides, id) === false) ids.add(id);
  const toolSwitches = Object.entries(overrides?.mcpServers ?? {}).flatMap(([key, on]) => {
    const slash = key.indexOf("/");
    return slash > 0 && !on ? [{ id: key.slice(0, slash), tool: key.slice(slash + 1) }] : [];
  });
  for (const { id } of toolSwitches) ids.add(id);
  for (const id of ids) {
    const seen = profile.seen[id];
    const claudeName = claudeToolPrefixName(seen?.names.claude ?? id);
    const codexName = seen?.names.codex;
    if (!serverOn(profile, overrides, id)) {
      claudeDeny.add(`mcp__${claudeName}`);
      if (codexName !== undefined) codexConfig[`mcp_servers.${codexName}.enabled`] = false;
      continue;
    }
    const tools = toolSwitches.filter((entry) => entry.id === id).map((entry) => entry.tool);
    if (tools.length === 0) continue;
    for (const tool of tools) claudeDeny.add(`mcp__${claudeName}__${tool}`);
    if (codexName !== undefined) {
      codexConfig[`mcp_servers.${codexName}.disabled_tools`] = tools.toSorted();
    }
  }
  return { claudeDeny: [...claudeDeny].toSorted(), codexConfig };
}

/** The provider's own servers as rows in T3's tool listing, after the servers T3 defines. */
export function nativeServerRows(
  profile: ThreadToolsProfile,
  overrides: ThreadToolOverrides | undefined,
  t3Rows: ReadonlyArray<AgentToolsMcpServer>,
): ReadonlyArray<AgentToolsMcpServer> {
  const taken = new Set(t3Rows.map((row) => row.name));
  const ids = new Set([...Object.keys(profile.seen), ...Object.keys(profile.defaults)]);
  const rows = [...ids]
    .filter((id) => !taken.has(id) && !T3_SERVERS.has(id))
    .map((id): AgentToolsMcpServer => {
      const names = profile.seen[id]?.names ?? {};
      const from = [names.claude && "Claude", names.codex && "Codex"].filter(Boolean).join(", ");
      const label = names.claude ?? names.codex ?? id;
      return {
        name: id,
        // The id already reads as the name unless the provider's name differs, as connectors do.
        summary: [serverId(label) === id && label.toLowerCase() === id ? "" : label, from]
          .filter((part) => part.length > 0)
          .join(" · "),
        definedBy: "settings",
        settingsEnabled: defaultOn(profile, id),
        enabled: serverOn(profile, overrides, id),
      };
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
  return [...t3Rows, ...rows];
}

// ── Defaults ────────────────────────────────────────────────────────

/** One server on the defaults screen. */
export interface DefaultToolRow {
  readonly id: string;
  /** The provider's name for it, made readable: "claude.ai Slack" reads "Slack". */
  readonly label: string;
  readonly providers: ReadonlyArray<NativeProvider>;
  /** Tools seen in Claude sessions; null when no Claude session reported any. */
  readonly toolCount: number | null;
  readonly on: boolean;
  /** T3's own servers: always on by default. */
  readonly fixed: boolean;
}

const T3_LABELS: Readonly<Record<string, string>> = {
  "t3-code": "T3 Code",
  "t3-code-direct": "T3 Code (direct)",
};

/** "claude.ai Google Drive" reads "Google Drive"; "chrome-devtools" reads "Chrome devtools". */
export function readableServerName(name: string): string {
  const bare = name.replace(/^claude\.ai\s+/i, "").trim();
  if (/[A-Z ]/.test(bare)) return bare;
  const spaced = bare.replace(/[-_]+/g, " ").trim();
  return spaced.length === 0 ? name : spaced[0]!.toUpperCase() + spaced.slice(1);
}

/** Every server the profile knows, T3's own first, then by name. */
export function defaultToolRows(profile: ThreadToolsProfile): ReadonlyArray<DefaultToolRow> {
  const fixed = [...T3_SERVERS].map((id): DefaultToolRow => ({
    id,
    label: T3_LABELS[id] ?? id,
    providers: [],
    toolCount: null,
    on: true,
    fixed: true,
  }));
  const ids = new Set([...Object.keys(profile.seen), ...Object.keys(profile.defaults)]);
  const rows = [...ids]
    .filter((id) => !T3_SERVERS.has(id))
    .map((id): DefaultToolRow => {
      const seen = profile.seen[id];
      const names = seen?.names ?? {};
      const providers = (["claude", "codex"] as const).filter((p) => names[p] !== undefined);
      return {
        id,
        label: readableServerName(names.claude ?? names.codex ?? id),
        providers,
        toolCount: seen?.tools === undefined ? null : seen.tools.length,
        on: defaultOn(profile, id),
        fixed: false,
      };
    })
    .toSorted((left, right) => left.label.localeCompare(right.label));
  return [...fixed, ...rows];
}

/**
 * The profile with these defaults applied; "on" drops the entry. T3's own servers stay on, so
 * turning one off returns the reason instead of a profile.
 */
export function withDefaultChanges(
  profile: ThreadToolsProfile,
  changes: Readonly<Record<string, "on" | "off">>,
): ThreadToolsProfile | string {
  const defaults: Record<string, "on" | "off"> = { ...profile.defaults };
  for (const [id, value] of Object.entries(changes)) {
    if (T3_SERVERS.has(id)) {
      if (value === "off") return "T3's own tools cannot default to off; turn them off per thread.";
      continue;
    }
    if (value === "on") delete defaults[id];
    else defaults[id] = "off";
  }
  return { ...profile, defaults };
}

/** The tool-name prefixes a server's calls carry in turn items, from each provider's name. */
export function serverToolPrefixes(profile: ThreadToolsProfile, id: string): ReadonlyArray<string> {
  const names = profile.seen[id]?.names ?? {};
  const prefixes = new Set([`mcp__${claudeToolPrefixName(names.claude ?? id)}__`]);
  if (names.codex !== undefined) {
    prefixes.add(`mcp__${claudeToolPrefixName(names.codex)}__`);
    prefixes.add(`${names.codex}.`);
  }
  return [...prefixes];
}

/** An open thread and the tool names its recent turns called. */
export interface RecentToolUse {
  readonly threadId: string;
  readonly title: string;
  readonly toolNames: ReadonlyArray<string>;
}

/** For each switchable server, the threads in `uses` that called one of its tools. */
export function serversUsedBy(
  profile: ThreadToolsProfile,
  uses: ReadonlyArray<RecentToolUse>,
): ReadonlyMap<string, ReadonlyArray<RecentToolUse>> {
  const result = new Map<string, Array<RecentToolUse>>();
  for (const row of defaultToolRows(profile)) {
    if (row.fixed) continue;
    const prefixes = serverToolPrefixes(profile, row.id);
    const users = uses.filter((use) =>
      use.toolNames.some((tool) => prefixes.some((prefix) => tool.startsWith(prefix))),
    );
    if (users.length > 0) result.set(row.id, users);
  }
  return result;
}

/** Whether the thread has its own switch for this server (otherwise it follows the default). */
export function followsDefault(overrides: ThreadToolOverrides | undefined, id: string): boolean {
  return switchFor(overrides, id) === undefined;
}

/** The thread's switches with this server on, so a default of "off" passes it by. */
export function withKeptOn(
  overrides: ThreadToolOverrides | undefined,
  id: string,
): ThreadToolOverrides {
  return { ...overrides, mcpServers: { ...overrides?.mcpServers, [id]: true } };
}

/** Merges what a provider reported into the profile; returns the same object when nothing changed. */
export function withSeenServers(
  profile: ThreadToolsProfile,
  provider: NativeProvider,
  servers: ReadonlyArray<{ readonly name: string; readonly tools?: ReadonlyArray<string> }>,
): ThreadToolsProfile {
  let changed = false;
  const seen: Record<string, SeenServer> = { ...profile.seen };
  for (const server of servers) {
    const id = serverId(server.name);
    if (id.length === 0 || T3_SERVERS.has(id) || T3_SERVERS.has(server.name)) continue;
    const before = seen[id];
    const tools = [...new Set([...(before?.tools ?? []), ...(server.tools ?? [])])].toSorted();
    const next: SeenServer = {
      names: { ...before?.names, [provider]: server.name },
      ...(tools.length === 0 ? {} : { tools }),
    };
    if (JSON.stringify(before) !== JSON.stringify(next)) {
      seen[id] = next;
      changed = true;
    }
  }
  return changed ? { ...profile, seen } : profile;
}

/** Claude's init frame: its servers, and the `mcp__<server>__<tool>` names it exposes. */
export function claudeInitServers(
  servers: ReadonlyArray<{ readonly name: string }>,
  tools: ReadonlyArray<string>,
): ReadonlyArray<{ readonly name: string; readonly tools: ReadonlyArray<string> }> {
  return servers.map((server) => {
    const prefix = `mcp__${claudeToolPrefixName(server.name)}__`;
    return {
      name: server.name,
      tools: tools.flatMap((tool) => (tool.startsWith(prefix) ? [tool.slice(prefix.length)] : [])),
    };
  });
}

// ── The profile file ────────────────────────────────────────────────

let profilePath: string | undefined;
let cached: { readonly mtimeMs: number; readonly profile: ThreadToolsProfile } | undefined;

/** Points the store at this server's state folder. Until then every thread gets every server. */
export function configureThreadToolsStore(stateDir: string | undefined): void {
  profilePath =
    stateDir === undefined ? undefined : NodePath.join(stateDir, "personal", "thread-tools.json");
  cached = undefined;
}

function decodeProfile(text: string): ThreadToolsProfile {
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== "object") return EMPTY_PROFILE;
  const defaults = Reflect.get(raw, "defaults");
  const seen = Reflect.get(raw, "seen");
  return {
    defaults: defaults !== null && typeof defaults === "object" ? defaults : {},
    seen: seen !== null && typeof seen === "object" ? seen : {},
  };
}

export function readThreadToolsProfile(): ThreadToolsProfile {
  if (profilePath === undefined) return EMPTY_PROFILE;
  try {
    const { mtimeMs } = NodeFS.statSync(profilePath);
    if (cached?.mtimeMs === mtimeMs) return cached.profile;
    const profile = decodeProfile(NodeFS.readFileSync(profilePath, "utf8"));
    cached = { mtimeMs, profile };
    return profile;
  } catch {
    return cached?.profile ?? EMPTY_PROFILE;
  }
}

export function writeThreadToolsProfile(profile: ThreadToolsProfile): void {
  if (profilePath === undefined) return;
  NodeFS.mkdirSync(NodePath.dirname(profilePath), { recursive: true });
  const temp = `${profilePath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(profile, null, 2)}\n`);
  NodeFS.renameSync(temp, profilePath);
  cached = { mtimeMs: NodeFS.statSync(profilePath).mtimeMs, profile };
}

/** Records servers a provider reported. Never throws: a listing aid must not break a session. */
export function recordSeenServers(
  provider: NativeProvider,
  servers: ReadonlyArray<{ readonly name: string; readonly tools?: ReadonlyArray<string> }>,
): void {
  if (profilePath === undefined || servers.length === 0) return;
  try {
    const profile = readThreadToolsProfile();
    const next = withSeenServers(profile, provider, servers);
    if (next !== profile) writeThreadToolsProfile(next);
  } catch {
    // Listing only; the session goes on.
  }
}

// ── Hook helpers, one call per upstream hook point ──────────────────

/** For `resolveAgentTools`: the thread's provider-side blocks, from the profile on disk. */
function threadNativeBlocks(
  overrides: ThreadToolOverrides | undefined,
): NativeToolBlocks | undefined {
  const blocks = resolveNativeBlocks(readThreadToolsProfile(), overrides);
  return blocks.claudeDeny.length === 0 && Object.keys(blocks.codexConfig).length === 0
    ? undefined
    : blocks;
}

/** For `listAgentTools`: T3's rows plus the provider's own servers. */
export function withNativeServerRows(
  rows: ReadonlyArray<AgentToolsMcpServer>,
  overrides: ThreadToolOverrides | undefined,
): Array<AgentToolsMcpServer> {
  return [...nativeServerRows(readThreadToolsProfile(), overrides, rows)];
}

/** For `resolveAgentTools`: a session's tools with the thread's provider-side blocks attached. */
export function withThreadNativeBlocks<
  Tools extends { readonly fingerprint: string; readonly nativeBlocks?: NativeToolBlocks },
>(tools: Tools, overrides: ThreadToolOverrides | undefined): Tools {
  const nativeBlocks = threadNativeBlocks(overrides);
  if (nativeBlocks === undefined) return tools;
  // A changed block changes the fingerprint, so a live process reads as stale.
  const fingerprint = JSON.stringify({ tools: tools.fingerprint, nativeBlocks });
  return { ...tools, nativeBlocks, fingerprint };
}
