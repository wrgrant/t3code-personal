import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/environments/primary/target", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `http://localhost:3773${path}`,
}));
vi.mock("~/environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "token",
}));
vi.mock("~/state/environments", () => ({
  readPrimaryEnvironmentId: () => "env-local",
}));

const { canWatch, refreshWatch, toggleWatch, useWatchStore } = await import("./watchStore");

const ref = (environmentId: string, threadId = "thread-1") =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  }) as ScopedThreadRef;

const respond = (body: unknown, ok = true) =>
  vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  }));

afterEach(() => {
  vi.unstubAllGlobals();
  useWatchStore.setState({ watched: {} });
});

describe("watch (client mirror)", () => {
  it("watches on the server and shows the ring at once, then stops", async () => {
    const fetch = respond({ watched: true });
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { location: { origin: "http://localhost:5733" } });
    expect(toggleWatch(ref("env-local"))).toBe(true);
    expect(scopedThreadKey(ref("env-local")) in useWatchStore.getState().watched).toBe(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://localhost:3773/api/personal/watch");
    expect(JSON.parse(String(init!.body))).toEqual({ threadId: "thread-1", watched: true });
    expect(toggleWatch(ref("env-local"))).toBe(false);
    expect(useWatchStore.getState().watched).toEqual({});
  });

  it("takes the ring back when the server can't be reached", async () => {
    vi.stubGlobal("fetch", respond({}, false));
    vi.stubGlobal("window", { location: { origin: "http://localhost:3773" } });
    const onError = vi.fn();
    expect(toggleWatch(ref("env-local"), onError)).toBe(true);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(useWatchStore.getState().watched).toEqual({});
  });

  it("mirrors the server's list, so a settled thread loses its watch", async () => {
    useWatchStore.setState({ watched: { stale: true } });
    vi.stubGlobal("fetch", respond({ threadIds: ["thread-2"] }));
    vi.stubGlobal("window", { location: { origin: "http://localhost:3773" } });
    await refreshWatch(EnvironmentId.make("env-local"));
    expect(useWatchStore.getState().watched).toEqual({
      [scopedThreadKey(ref("env-local", "thread-2"))]: true,
    });
  });

  it("offers watching only for this machine's threads", () => {
    expect(canWatch(ref("env-local"))).toBe(true);
    expect(canWatch(ref("env-remote"))).toBe(false);
  });
});
