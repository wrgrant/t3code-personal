import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const requestEnvironmentRoute =
  vi.fn<
    (environmentId: string, route: string, init?: { method?: string; body?: string }) => unknown
  >();
vi.mock("../environmentRequest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../environmentRequest")>();
  return {
    requestEnvironmentRoute: async (...args: Parameters<typeof requestEnvironmentRoute>) =>
      requestEnvironmentRoute(...args),
    requestFirstAnswering: (candidates: ReadonlyArray<EnvironmentId>, route: string) =>
      actual.requestFirstAnswering(candidates, route, async (environmentId, path) =>
        requestEnvironmentRoute(environmentId, path),
      ),
  };
});

const {
  formatTokens,
  loadDefaultTools,
  nativeProvider,
  saveDefaultTool,
  serverSource,
  upfrontFor,
} = await import("./defaultTools");

const ROUTE = "/api/personal/thread-tools/defaults";
const env = (id: string) => EnvironmentId.make(id);

afterEach(() => requestEnvironmentRoute.mockReset());

describe("default tools (client)", () => {
  it("reads the open thread's environment", async () => {
    requestEnvironmentRoute.mockResolvedValue({ servers: [] });
    const result = await loadDefaultTools(env("env-thread"), [env("env-local")]);
    expect(result.environmentId).toBe("env-thread");
    expect(requestEnvironmentRoute).toHaveBeenCalledWith("env-thread", ROUTE);
  });

  it("without a thread, uses the first environment whose server answers", async () => {
    requestEnvironmentRoute.mockImplementation(async (environmentId) => {
      if (environmentId === "env-upstream") throw { status: 404 };
      return { servers: [] };
    });
    const result = await loadDefaultTools(null, [env("env-upstream"), env("env-fork")]);
    expect(result.environmentId).toBe("env-fork");
  });

  it("rejects when no connected server serves the route", async () => {
    requestEnvironmentRoute.mockRejectedValue({ status: 404 });
    await expect(loadDefaultTools(null, [env("env-upstream")])).rejects.toBeInstanceOf(Error);
  });

  it("saves to the environment that listed the defaults", async () => {
    requestEnvironmentRoute.mockResolvedValue({ servers: [], kept: [], skipped: [] });
    await saveDefaultTool(env("env-fork"), "github", false, ["thread-1"]);
    const [environmentId, route, init] = requestEnvironmentRoute.mock.calls[0]!;
    expect(environmentId).toBe("env-fork");
    expect(route).toBe(ROUTE);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init!.body))).toEqual({
      defaults: { github: "off" },
      keepOn: ["thread-1"],
    });
  });

  it("names where a server comes from, T3-managed ones by their URL", () => {
    const base = {
      label: "",
      toolCount: null,
      on: false,
      fixed: false,
      size: null,
      usedBy: [],
      locked: [],
    };
    expect(
      serverSource({
        ...base,
        id: "fusion",
        providers: [],
        source: "t3",
        detail: "http://127.0.0.1:27182/mcp",
      }),
    ).toBe("T3 · http://127.0.0.1:27182/mcp");
    expect(
      serverSource({
        ...base,
        id: "claude_ai_gmail",
        providers: ["claude"],
        source: "provider",
        detail: "claude.ai",
      }),
    ).toBe("claude.ai · Claude");
    expect(
      serverSource({
        ...base,
        id: "garage",
        providers: ["claude", "codex"],
        source: "provider",
        detail: "",
      }),
    ).toBe("Claude, Codex");
  });

  it("prints sizes compactly", () => {
    expect(formatTokens(482)).toBe("482");
    expect(formatTokens(28_589)).toBe("28.6k");
    expect(formatTokens(139_709)).toBe("140k");
  });

  it("names a thread's provider by its driver", () => {
    expect(nativeProvider("claudeAgent")).toBe("claude");
    expect(nativeProvider("codex")).toBe("codex");
    expect(nativeProvider("cursor")).toBe("cursor");
    expect(nativeProvider("antigravity")).toBe("antigravity");
    expect(nativeProvider("opencode")).toBeNull();
    expect(nativeProvider(undefined)).toBeNull();
  });

  it("charges each provider what it puts in the prompt up front", () => {
    const measured = { tokens: 30_712, upfront: 49, tools: 31, measuredAt: "2026-12-08" };
    const estimated = { ...measured, estimated: true };
    // Claude and Codex defer MCP tools behind tool search; Codex's figure is an estimate.
    expect(upfrontFor(measured, "claude", false)).toEqual({ tokens: 49, estimated: false });
    expect(upfrontFor(estimated, "claude", false)).toEqual({ tokens: 49, estimated: true });
    expect(upfrontFor(measured, "codex", false)).toEqual({ tokens: 49, estimated: true });
    // Cursor lists every tool; Antigravity lists other servers in full but proxies T3's own.
    expect(upfrontFor(measured, "cursor", false)).toEqual({ tokens: 30_712, estimated: true });
    expect(upfrontFor(measured, "antigravity", false)).toEqual({ tokens: 30_712, estimated: true });
    expect(upfrontFor(measured, "antigravity", true)).toEqual({ tokens: 49, estimated: true });
    expect(upfrontFor(measured, null, false)).toEqual({ tokens: 49, estimated: false });
  });
});
