/**
 * Keychain items a lock-screen answer needs (README: phoneIncomingCalls). expo-secure-store's
 * default can't be read while locked; re-saved as `AFTER_FIRST_UNLOCK` while unlocked, an item
 * keeps that through later plain saves (an update leaves access alone) until it is deleted.
 */
export const LOCKED_READABLE_KEYS = [
  // apps/mobile/src/connection/catalog-store.ts: the saved environments.
  "t3code.connection-catalog.v1",
  // apps/mobile/src/features/cloud/dpop.ts: signs every T3 Connect request.
  "t3code.cloud.dpop-proof-key",
  // apps/mobile/src/features/cloud/managedRelayTokenStore.ts: the relay's access tokens.
  "t3code.cloud.relay-access-tokens",
  // apps/mobile/src/persistence/mobile-storage.ts: ids the connection reports.
  "t3code.agent-awareness.device-id",
  "t3code.analytics.device-id",
] as const;

export interface KeychainStore {
  readonly getItemAsync: (key: string) => Promise<string | null>;
  readonly setItemAsync: (
    key: string,
    value: string,
    options: { readonly keychainAccessible: number },
  ) => Promise<void>;
}

/** Re-saves each present item as readable after first unlock; a failed item is left as it was. */
export async function keepReadableWhileLocked(
  store: KeychainStore,
  afterFirstUnlock: number,
): Promise<number> {
  let moved = 0;
  for (const key of LOCKED_READABLE_KEYS) {
    try {
      const value = await store.getItemAsync(key);
      if (value === null) continue;
      await store.setItemAsync(key, value, { keychainAccessible: afterFirstUnlock });
      moved += 1;
    } catch {
      // Locked, or the item is mid-write elsewhere: the next pass tries again.
    }
  }
  return moved;
}
