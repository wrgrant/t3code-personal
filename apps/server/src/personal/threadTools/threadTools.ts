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

/** What a server's tool definitions cost a prompt, as Claude counted them in a session. */
export interface ServerSize {
  /** Every tool definition plus the server's instructions, in tokens. */
  readonly tokens: number;
  /** The part Claude puts in the prompt up front; the rest it loads when a tool is searched for. */
  readonly upfront: number;
  readonly tools: number;
  readonly measuredAt: string;
}

export interface ThreadToolsProfile {
  /** Per-server default; `"off"` keeps a server off until a thread turns it on. */
  readonly defaults: Readonly<Record<string, "on" | "off">>;
  readonly seen: Readonly<Record<string, SeenServer>>;
  /** Per server id, T3's own and T3-managed servers included. */
  readonly sizes?: Readonly<Record<string, ServerSize>>;
  /** Named sets of servers to turn on together: `"email": ["claude_ai_gmail", …]`. */
  readonly sets?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Servers a scheduled task's new thread starts with, by task id: a set name or server list. */
  readonly scheduled?: Readonly<Record<string, string | ReadonlyArray<string>>>;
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
  // A default of "off" covers the servers T3's settings define too (`withDefaultSwitches`).
  const managed = t3Rows.map((row): AgentToolsMcpServer => {
    if (!row.settingsEnabled || profile.defaults[row.name] !== "off") return row;
    return { ...row, settingsEnabled: false, enabled: switchFor(overrides, row.name) ?? false };
  });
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
  return [...managed, ...rows];
}

/**
 * The thread's switches plus an "off" for each server defaulted off that it has no switch for,
 * so a T3-managed server follows its default the way a provider's own servers do.
 */
export function withDefaultSwitches(
  profile: ThreadToolsProfile,
  overrides: ThreadToolOverrides | undefined,
): ThreadToolOverrides | undefined {
  const off = Object.entries(profile.defaults).flatMap(([id, value]) =>
    value === "off" && !T3_SERVERS.has(id) && switchFor(overrides, id) === undefined ? [id] : [],
  );
  if (off.length === 0) return overrides;
  const defaults = Object.fromEntries(off.map((id) => [id, false]));
  return { ...overrides, mcpServers: { ...defaults, ...overrides?.mcpServers } };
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
  /** `t3`: T3's own servers and the ones its settings define; `provider`: the provider loads it. */
  readonly source: "t3" | "provider";
  /** Where it comes from: a T3-managed server's URL or command, or a connector's "claude.ai". */
  readonly detail: string;
  readonly size: ServerSize | null;
}

/** A server T3's settings define, as the defaults screen lists it. */
export interface ManagedServer {
  readonly name: string;
  /** Its URL or command. */
  readonly summary: string;
  readonly enabled: boolean;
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

/** Every server the profile and T3's settings know: T3's own first, then by name. */
export function defaultToolRows(
  profile: ThreadToolsProfile,
  managed: ReadonlyArray<ManagedServer> = [],
): ReadonlyArray<DefaultToolRow> {
  const size = (id: string) => profile.sizes?.[id] ?? null;
  const fixed = [...T3_SERVERS].map((id): DefaultToolRow => ({
    id,
    label: T3_LABELS[id] ?? id,
    providers: [],
    toolCount: null,
    on: true,
    fixed: true,
    source: "t3",
    detail: "",
    size: size(id),
  }));
  const managedRows = managed
    .filter((server) => !T3_SERVERS.has(server.name))
    .map((server): DefaultToolRow => ({
      id: server.name,
      label: readableServerName(server.name),
      providers: [],
      toolCount: size(server.name)?.tools ?? null,
      on: server.enabled && defaultOn(profile, server.name),
      fixed: false,
      source: "t3",
      detail: server.summary,
      size: size(server.name),
    }));
  const taken = new Set(managed.map((server) => server.name));
  const ids = new Set([...Object.keys(profile.seen), ...Object.keys(profile.defaults)]);
  const rows = [...ids]
    .filter((id) => !T3_SERVERS.has(id) && !taken.has(id))
    .map((id): DefaultToolRow => {
      const seen = profile.seen[id];
      const names = seen?.names ?? {};
      const providers = (["claude", "codex"] as const).filter((p) => names[p] !== undefined);
      const name = names.claude ?? names.codex ?? id;
      return {
        id,
        label: readableServerName(name),
        providers,
        toolCount: seen?.tools === undefined ? (size(id)?.tools ?? null) : seen.tools.length,
        on: defaultOn(profile, id),
        fixed: false,
        source: "provider",
        detail: /^claude\.ai\s/i.test(name) ? "claude.ai" : "",
        size: size(id),
      };
    });
  return [
    ...fixed,
    ...[...managedRows, ...rows].toSorted((a, b) => a.label.localeCompare(b.label)),
  ];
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

/** The thread's switches with the requested changes; a switch equal to the default is dropped. */
export function applySwitches(
  overrides: ThreadToolOverrides | undefined,
  rows: ReadonlyArray<{ readonly name: string; readonly settingsEnabled: boolean }>,
  servers: Readonly<Record<string, boolean | null>>,
  tools: Readonly<Record<string, boolean | null>>,
): ThreadToolOverrides {
  const next: Record<string, boolean> = { ...overrides?.mcpServers };
  const defaults = new Map(rows.map((row) => [row.name, row.settingsEnabled]));
  for (const [name, on] of Object.entries(servers)) {
    // T3's own server is on by default and not listed.
    const fallback = defaults.get(name) ?? true;
    if (on === null || on === fallback) delete next[name];
    else next[name] = on;
  }
  for (const [key, on] of Object.entries(tools)) {
    if (on === null || on) delete next[key];
    else next[key] = false;
  }
  const { mcpServers: _servers, ...rest } = overrides ?? {};
  return Object.keys(next).length === 0 ? rest : { ...rest, mcpServers: next };
}

// ── Names, sets and launch switches ─────────────────────────────────

/** A server's readable name: "claude_ai_gmail" reads "Gmail", T3's own read "T3 Code". */
export function serverLabel(profile: ThreadToolsProfile, id: string): string {
  const names = profile.seen[id]?.names ?? {};
  return T3_LABELS[id] ?? readableServerName(names.claude ?? names.codex ?? id);
}

/**
 * Server ids for names as people and agents write them: an id, a provider's name, a readable
 * name, or a unique part of one ("gmail", "calendar"). Unmatched names come back in `unknown`.
 */
export function resolveServerNames(
  profile: ThreadToolsProfile,
  names: ReadonlyArray<string>,
  extraIds: ReadonlyArray<string> = [],
): { readonly ids: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> } {
  const known = [
    ...new Set([
      ...T3_SERVERS,
      ...Object.keys(profile.seen),
      ...Object.keys(profile.defaults),
      ...extraIds,
    ]),
  ];
  const keys = (id: string) => {
    const names = profile.seen[id]?.names ?? {};
    return [id, serverLabel(profile, id), names.claude, names.codex].flatMap((name) =>
      name === undefined ? [] : [name.toLowerCase(), serverId(name)],
    );
  };
  const ids: Array<string> = [];
  const unknown: Array<string> = [];
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (name.length === 0) continue;
    const exact = known.find((id) => keys(id).includes(name) || keys(id).includes(serverId(name)));
    const partial = known.filter((id) => serverLabel(profile, id).toLowerCase().includes(name));
    const match = exact ?? (partial.length === 1 ? partial[0] : undefined);
    if (match === undefined) unknown.push(raw);
    else if (!ids.includes(match)) ids.push(match);
  }
  return { ids, unknown };
}

/** The servers a named set holds, or undefined for an unknown set. */
export function setServers(
  profile: ThreadToolsProfile,
  name: string,
): ReadonlyArray<string> | undefined {
  return profile.sets?.[name.trim().toLowerCase()];
}

/** The profile with a set defined, replaced, or (servers `null`) removed. */
export function withSet(
  profile: ThreadToolsProfile,
  name: string,
  servers: ReadonlyArray<string> | null,
): ThreadToolsProfile {
  const sets: Record<string, ReadonlyArray<string>> = { ...profile.sets };
  const key = name.trim().toLowerCase();
  if (servers === null || servers.length === 0) delete sets[key];
  else sets[key] = [...new Set(servers)];
  return { ...profile, sets };
}

/** Switches that turn these servers on for a new thread: `toolOverrides` for `thread.create`. */
export function launchOverrides(ids: ReadonlyArray<string>): ThreadToolOverrides | undefined {
  return ids.length === 0
    ? undefined
    : { mcpServers: Object.fromEntries(ids.map((id) => [id, true])) };
}

/** Servers named by a set name or a list, through the profile's sets. */
export function serversFor(
  profile: ThreadToolsProfile,
  spec: string | ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (typeof spec === "string") return setServers(profile, spec) ?? [];
  return spec.flatMap((entry) => setServers(profile, entry) ?? [entry]);
}

/**
 * For the scheduled-task launch: `{ toolOverrides }` with the servers `thread-tools.json` maps to
 * this task id under `scheduled`, or `{}`. Read at launch, so editing the file needs no restart.
 */
export function scheduledTaskToolOverrides(taskId: string): {
  readonly toolOverrides?: ThreadToolOverrides;
} {
  const profile = readThreadToolsProfile();
  const spec = profile.scheduled?.[taskId];
  if (spec === undefined) return {};
  const overrides = launchOverrides(serversFor(profile, spec));
  return overrides === undefined ? {} : { toolOverrides: overrides };
}

/**
 * The server switches a call asks for, by id: names resolved ("gmail" is `claude_ai_gmail`), a
 * set's servers turned on. A string is the refusal.
 */
export function requestedSwitches(
  profile: ThreadToolsProfile,
  rows: ReadonlyArray<{ readonly name: string }>,
  input: {
    readonly servers?: Readonly<Record<string, boolean | null>> | undefined;
    readonly set?: string | undefined;
  },
): Record<string, boolean | null> | string {
  const result: Record<string, boolean | null> = {};
  const extra = rows.map((row) => row.name);
  if (input.set !== undefined) {
    const ids = setServers(profile, input.set);
    if (ids === undefined) {
      const known = Object.keys(profile.sets ?? {});
      return `No tool set "${input.set}". Sets: ${known.length === 0 ? "none yet (defineSet makes one)" : known.join(", ")}.`;
    }
    for (const id of ids) result[id] = true;
  }
  for (const [name, on] of Object.entries(input.servers ?? {})) {
    const { ids, unknown } = resolveServerNames(profile, [name], extra);
    if (unknown.length > 0) {
      return `Unknown server "${name}". Call thread_tools with no arguments for the catalogue.`;
    }
    for (const id of ids) result[id] = on;
  }
  return result;
}

const OFF_SHOWN = 8;

/** `Off in this thread: Gmail, Slack (+3 more).`, or "" when nothing is off. */
export function offInThreadClause(labels: ReadonlyArray<string>): string {
  if (labels.length === 0) return "";
  const sorted = [...labels].toSorted((left, right) => left.localeCompare(right));
  const shown = sorted.slice(0, OFF_SHOWN).join(", ");
  const more = sorted.length > OFF_SHOWN ? ` (+${sorted.length - OFF_SHOWN} more)` : "";
  return `Off in this thread: ${shown}${more}.`;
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

// ── Sizes ───────────────────────────────────────────────────────────

/** The parts of Claude's context-usage reply (`getContextUsage`) that sizes come from. */
export interface ClaudeContextUsage {
  readonly mcpTools?: ReadonlyArray<{
    readonly serverName: string;
    readonly tokens: number;
    readonly isLoaded?: boolean;
  }>;
  readonly mcpInstructions?: ReadonlyArray<{
    readonly serverName: string;
    readonly tokens: number;
  }>;
}

/** Per server id, the tokens Claude counted for its tool definitions and instructions. */
export function sizesFromContextUsage(
  usage: ClaudeContextUsage,
  measuredAt: string,
): Record<string, ServerSize> {
  const sizes: Record<string, { tokens: number; upfront: number; tools: number }> = {};
  const entry = (name: string) => (sizes[serverId(name)] ??= { tokens: 0, upfront: 0, tools: 0 });
  for (const tool of usage.mcpTools ?? []) {
    const size = entry(tool.serverName);
    size.tools += 1;
    size.tokens += tool.tokens;
    // A CLI without tool search loads every tool, so an absent flag counts as loaded.
    if (tool.isLoaded !== false) size.upfront += tool.tokens;
  }
  // Instructions sit in the prompt whether or not a tool loads.
  for (const instructions of usage.mcpInstructions ?? []) {
    const id = serverId(instructions.serverName);
    if (sizes[id] === undefined) continue;
    sizes[id].tokens += instructions.tokens;
    sizes[id].upfront += instructions.tokens;
  }
  return Object.fromEntries(
    Object.entries(sizes).map(([id, size]) => [id, { ...size, measuredAt }]),
  );
}

/**
 * Whether a session's init frame shows a server whose size is unknown or whose tool count
 * changed, so it is worth asking Claude to count again.
 */
export function needsMeasuring(
  profile: ThreadToolsProfile,
  servers: ReadonlyArray<{ readonly name: string; readonly tools: ReadonlyArray<string> }>,
): boolean {
  return servers.some((server) => {
    if (server.tools.length === 0) return false;
    const size = profile.sizes?.[serverId(server.name)];
    return size === undefined || size.tools !== server.tools.length;
  });
}

/** The profile with these sizes replacing the ones it had for the same servers. */
export function withSizes(
  profile: ThreadToolsProfile,
  sizes: Readonly<Record<string, ServerSize>>,
): ThreadToolsProfile {
  if (Object.keys(sizes).length === 0) return profile;
  return { ...profile, sizes: { ...profile.sizes, ...sizes } };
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
  const field = (name: string) => {
    const value: unknown = Reflect.get(raw, name);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  };
  const sizes = field("sizes");
  const sets = field("sets");
  const scheduled = field("scheduled");
  return {
    defaults: field("defaults") ?? {},
    seen: field("seen") ?? {},
    ...(sizes === undefined ? {} : { sizes }),
    ...(sets === undefined ? {} : { sets }),
    ...(scheduled === undefined ? {} : { scheduled }),
  } as ThreadToolsProfile;
}

/** A file beside the profile, in `<state>/personal/`; undefined until the store is configured. */
export function personalStateFile(name: string): string | undefined {
  return profilePath === undefined ? undefined : NodePath.join(NodePath.dirname(profilePath), name);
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

/** Records sizes Claude counted. Never throws, like `recordSeenServers`. */
export function recordSizes(sizes: Readonly<Record<string, ServerSize>>): void {
  if (profilePath === undefined || Object.keys(sizes).length === 0) return;
  try {
    writeThreadToolsProfile(withSizes(readThreadToolsProfile(), sizes));
  } catch {
    // A meter aid; the session goes on.
  }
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

/**
 * For `resolveAgentTools`: a session's tools without the T3-managed servers the thread follows an
 * "off" default for, and with its provider-side blocks attached.
 */
export function withThreadNativeBlocks<
  Tools extends {
    readonly servers: ReadonlyArray<{ readonly name: string }>;
    readonly fingerprint: string;
    readonly nativeBlocks?: NativeToolBlocks;
  },
>(tools: Tools, overrides: ThreadToolOverrides | undefined): Tools {
  const switches = withDefaultSwitches(readThreadToolsProfile(), overrides)?.mcpServers ?? {};
  const servers = tools.servers.filter((server) => switches[server.name] !== false);
  const dropped = tools.servers.length - servers.length;
  const nativeBlocks = threadNativeBlocks(overrides);
  if (nativeBlocks === undefined && dropped === 0) return tools;
  // A changed block or server list changes the fingerprint, so a live process reads as stale.
  const fingerprint = JSON.stringify({ tools: tools.fingerprint, servers, nativeBlocks });
  return {
    ...tools,
    servers,
    ...(nativeBlocks === undefined ? {} : { nativeBlocks }),
    fingerprint,
  };
}
