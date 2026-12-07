import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const requestEnvironmentRoute =
  vi.fn<
    (environmentId: string, route: string, init?: { method?: string; body?: string }) => unknown
  >();
vi.mock("../environmentRequest", () => ({
  requestEnvironmentRoute: async (...args: Parameters<typeof requestEnvironmentRoute>) =>
    requestEnvironmentRoute(...args),
}));

const { canSettleWhenDone, refreshSettleWhenDone, toggleSettleWhenDone, useSettleWhenDoneStore } =
  await import("./settleWhenDoneStore");

const ref = (environmentId: string, threadId = "thread-1") =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  }) as ScopedThreadRef;

afterEach(() => {
  requestEnvironmentRoute.mockReset();
  useSettleWhenDoneStore.setState({ armed: {}, byEnvironment: {}, unserved: {} });
});

describe("settle when done (client mirror)", () => {
  it("arms on the thread's own environment and shows the mark at once", async () => {
    requestEnvironmentRoute.mockResolvedValue({ armed: true });
    expect(toggleSettleWhenDone(ref("env-remote"))).toBe(true);
    expect(scopedThreadKey(ref("env-remote")) in useSettleWhenDoneStore.getState().armed).toBe(
      true,
    );
    await vi.waitFor(() => expect(requestEnvironmentRoute).toHaveBeenCalled());
    const [environmentId, route, init] = requestEnvironmentRoute.mock.calls[0]!;
    expect(environmentId).toBe("env-remote");
    expect(route).toBe("/api/personal/settle-when-done");
    expect(JSON.parse(String(init!.body))).toEqual({ threadId: "thread-1", armed: true });
  });

  it("puts the mark back when the server can't be reached", async () => {
    requestEnvironmentRoute.mockRejectedValue(new Error("offline"));
    const onError = vi.fn();
    expect(toggleSettleWhenDone(ref("env-local"), onError)).toBe(true);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(useSettleWhenDoneStore.getState().armed).toEqual({});
  });

  it("mirrors each environment's list, leaving the other environments' marks", async () => {
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: ["thread-1"] });
    await refreshSettleWhenDone(EnvironmentId.make("env-a"));
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: ["thread-2"] });
    await refreshSettleWhenDone(EnvironmentId.make("env-b"));
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: [] });
    await refreshSettleWhenDone(EnvironmentId.make("env-a"));
    expect(useSettleWhenDoneStore.getState().armed).toEqual({
      [scopedThreadKey(ref("env-b", "thread-2"))]: true,
    });
  });

  it("stops offering arming on an environment whose server lacks the route", async () => {
    expect(canSettleWhenDone(ref("env-upstream"))).toBe(true);
    requestEnvironmentRoute.mockRejectedValueOnce({ status: 404 });
    await expect(refreshSettleWhenDone(EnvironmentId.make("env-upstream"))).rejects.toBeDefined();
    expect(canSettleWhenDone(ref("env-upstream"))).toBe(false);
    expect(canSettleWhenDone(ref("env-fork"))).toBe(true);
  });
});
