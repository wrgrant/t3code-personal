import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { readVoiceSettings, VOICE_SETTINGS_ROUTE } from "@t3tools/shared/personal/voiceSettings";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { requestEnvironmentRoute } from "../environmentRoute";
import { applyVoiceSettings, voiceSettingsNow } from "../voiceCall/voiceCallStore";

/**
 * The phone's side of the shared voice settings (`/api/personal/voice/settings`): the server that
 * answers first holds them. Pulled when the app comes to the front and when Settings › Personal
 * opens; every change made on the phone is sent there. Without such a server, the phone's own saved
 * choice stands.
 */
let server: EnvironmentId | null = null;
let shared = false;
const listeners = new Set<() => void>();

function setShared(next: boolean) {
  if (shared === next) return;
  shared = next;
  for (const listener of listeners) listener();
}

/** Whether the voice settings shown are the server's shared copy, or only this phone's. */
export function useVoiceSettingsShared(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => shared,
    () => shared,
  );
}

export async function pullVoiceSettings(candidates: ReadonlyArray<EnvironmentId>) {
  for (const environmentId of candidates) {
    try {
      const body = await requestEnvironmentRoute(environmentId, VOICE_SETTINGS_ROUTE);
      server = environmentId;
      applyVoiceSettings(readVoiceSettings(body));
      setShared(true);
      return;
    } catch {
      // Not a fork server with the route, or offline: try the next.
    }
  }
  setShared(false);
}

/** Sends the phone's current choice to the server that holds the shared copy. */
export function pushVoiceSettings() {
  if (server === null) return;
  void requestEnvironmentRoute(server, VOICE_SETTINGS_ROUTE, {
    method: "POST",
    body: JSON.stringify(voiceSettingsNow()),
  }).catch(() => undefined);
}

/** Keeps the phone in step with the shared copy while the caller is mounted. */
export function useVoiceSettingsSync(): void {
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const key = [...connected].join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the fork server's voice settings, which have no push channel
  useEffect(() => {
    if (key === "") return;
    const ids = key.split("\n") as EnvironmentId[];
    void pullVoiceSettings(ids);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void pullVoiceSettings(ids);
    });
    return () => subscription.remove();
  }, [key]);
}
