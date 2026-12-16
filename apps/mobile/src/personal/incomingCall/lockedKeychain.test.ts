import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { keepReadableWhileLocked, LOCKED_READABLE_KEYS } from "./lockedKeychain";

const AFTER_FIRST_UNLOCK = 0;
const mobileSrc = NodePath.resolve(__dirname, "../..");
const read = (path: string) => NodeFS.readFileSync(NodePath.join(mobileSrc, path), "utf8");

describe("keychain items readable while locked", () => {
  it("re-saves each present item as readable after first unlock and skips missing ones", async () => {
    const items = new Map<string, string>([
      ["t3code.cloud.dpop-proof-key", "key"],
      ["t3code.connection-catalog.v1", "catalog"],
    ]);
    const saved: Array<[string, string, number]> = [];
    const moved = await keepReadableWhileLocked(
      {
        getItemAsync: async (key) => items.get(key) ?? null,
        setItemAsync: async (key, value, options) =>
          void saved.push([key, value, options.keychainAccessible]),
      },
      AFTER_FIRST_UNLOCK,
    );
    expect(moved).toBe(2);
    expect(saved).toEqual([
      ["t3code.connection-catalog.v1", "catalog", AFTER_FIRST_UNLOCK],
      ["t3code.cloud.dpop-proof-key", "key", AFTER_FIRST_UNLOCK],
    ]);
  });

  it("leaves an item it can't read (still locked) and carries on", async () => {
    const moved = await keepReadableWhileLocked(
      {
        getItemAsync: async (key) => {
          if (key === "t3code.connection-catalog.v1")
            throw new Error("errSecInteractionNotAllowed");
          return "value";
        },
        setItemAsync: async () => undefined,
      },
      AFTER_FIRST_UNLOCK,
    );
    expect(moved).toBe(LOCKED_READABLE_KEYS.length - 1);
  });

  // The keys are upstream's; this fails if a sync renames one, so the list can't go stale quietly.
  it("names keys upstream still uses", () => {
    const owners = [
      read("connection/catalog-store.ts"),
      read("features/cloud/dpop.ts"),
      read("features/cloud/managedRelayTokenStore.ts"),
      read("persistence/mobile-storage.ts"),
    ].join("\n");
    for (const key of LOCKED_READABLE_KEYS) expect(owners).toContain(`"${key}"`);
  });
});
