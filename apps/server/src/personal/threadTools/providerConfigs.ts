// oxlint-disable effecttsgo/node-builtin-import -- small synchronous reads of the providers' own MCP files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parse as parseJsonc } from "jsonc-parser";

/** The providers whose own MCP files T3 reads; Claude and Codex report their servers in session. */
export type ConfigFileProvider = "cursor" | "antigravity" | "gemini";

/**
 * The MCP servers Cursor, Antigravity and Gemini CLI load from their own files. T3 starts these
 * agents with their own config in place and has no per-session way to leave a file-defined
 * server out, so the menu lists them as set in that provider's config, switch disabled.
 * Cursor's project file (`<repo>/.cursor/mcp.json`) depends on the thread's folder and is not read.
 */
export interface ProviderConfigLocations {
  readonly home: string;
  /** T3's state folder; Antigravity's profiles live under `providers/antigravity/<key>`. */
  readonly stateDir: string | undefined;
}

/** Each provider's MCP files. */
function providerConfigFiles(
  locations: ProviderConfigLocations,
): ReadonlyArray<{ readonly provider: ConfigFileProvider; readonly files: ReadonlyArray<string> }> {
  const antigravityRoot =
    locations.stateDir === undefined
      ? undefined
      : NodePath.join(locations.stateDir, "providers", "antigravity");
  let profiles: ReadonlyArray<string> = [];
  try {
    profiles = antigravityRoot === undefined ? [] : NodeFS.readdirSync(antigravityRoot);
  } catch {
    profiles = [];
  }
  return [
    { provider: "cursor", files: [NodePath.join(locations.home, ".cursor", "mcp.json")] },
    {
      provider: "antigravity",
      files: profiles.map((key) =>
        NodePath.join(antigravityRoot!, key, "config", "mcp_config.json"),
      ),
    },
    { provider: "gemini", files: [NodePath.join(locations.home, ".gemini", "settings.json")] },
  ];
}

/** The enabled servers in an MCP file's `mcpServers` (JSON with comments); [] when unreadable. */
export function mcpFileServerNames(text: string): ReadonlyArray<string> {
  const value: unknown = parseJsonc(text, [], { allowTrailingComma: true });
  if (value === null || typeof value !== "object") return [];
  const servers: unknown = Reflect.get(value, "mcpServers");
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.entries(servers).flatMap(([name, server]) =>
    server !== null && typeof server === "object" && Reflect.get(server, "disabled") === true
      ? []
      : [name],
  );
}

function readNames(files: ReadonlyArray<string>): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const file of files) {
    try {
      for (const name of mcpFileServerNames(NodeFS.readFileSync(file, "utf8"))) names.add(name);
    } catch {
      // A missing or unreadable file lists nothing.
    }
  }
  return [...names];
}

/** Each provider's file-defined servers, read now. */
export function readProviderConfigServers(
  locations: ProviderConfigLocations,
): ReadonlyArray<{ readonly provider: ConfigFileProvider; readonly names: ReadonlyArray<string> }> {
  return providerConfigFiles(locations).map(({ provider, files }) => ({
    provider,
    names: readNames(files),
  }));
}
