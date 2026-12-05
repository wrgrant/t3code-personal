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

const { canSettleWhenDone, refreshSettleWhenDone, toggleSettleWhenDone, useSettleWhenDoneStore } =
  await import("./settleWhenDoneStore");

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
  useSettleWhenDoneStore.setState({ armed: {} });
});

describe("settle when done (client mirror)", () => {
  it("arms on the server and shows the mark at once", async () => {
    const fetch = respond({ armed: true });
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { location: { origin: "http://localhost:5733" } });
    expect(toggleSettleWhenDone(ref("env-local"))).toBe(true);
    expect(scopedThreadKey(ref("env-local")) in useSettleWhenDoneStore.getState().armed).toBe(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://localhost:3773/api/personal/settle-when-done");
    expect(JSON.parse(String(init!.body))).toEqual({ threadId: "thread-1", armed: true });
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer token");
  });

  it("puts the mark back when the server can't be reached", async () => {
    vi.stubGlobal("fetch", respond({}, false));
    vi.stubGlobal("window", { location: { origin: "http://localhost:3773" } });
    const onError = vi.fn();
    expect(toggleSettleWhenDone(ref("env-local"), onError)).toBe(true);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(useSettleWhenDoneStore.getState().armed).toEqual({});
  });

  it("mirrors the server's list, so a settled thread loses its mark", async () => {
    useSettleWhenDoneStore.setState({ armed: { stale: true } });
    vi.stubGlobal("fetch", respond({ threadIds: ["thread-2"] }));
    vi.stubGlobal("window", { location: { origin: "http://localhost:3773" } });
    await refreshSettleWhenDone(EnvironmentId.make("env-local"));
    expect(useSettleWhenDoneStore.getState().armed).toEqual({
      [scopedThreadKey(ref("env-local", "thread-2"))]: true,
    });
  });

  it("offers arming only for this machine's threads", () => {
    expect(canSettleWhenDone(ref("env-local"))).toBe(true);
    expect(canSettleWhenDone(ref("env-remote"))).toBe(false);
  });
});
