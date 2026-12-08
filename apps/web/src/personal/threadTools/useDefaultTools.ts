import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { personalServerCandidates } from "../environmentRequest";
import { type DefaultToolsListing, loadDefaultTools } from "./defaultTools";

/**
 * The fork server's per-server defaults and sizes while `active`: from `target`'s server, or
 * without one from the first connected fork server. `setListing` takes a save's fresh listing.
 */
export function useDefaultTools(target: EnvironmentId | null, active = true) {
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const [candidates] = useState(() => personalServerCandidates(primary, connected));
  /** The environment whose server answered; saves go there too. */
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [listing, setListing] = useState<DefaultToolsListing | null>(null);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's listing each time it is shown
  useEffect(() => {
    if (!active) return;
    let live = true;
    loadDefaultTools(target, candidates).then(
      (next) => {
        if (!live) return;
        setEnvironmentId(next.environmentId);
        setListing(next.listing);
        setError(null);
      },
      (cause: unknown) => live && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      live = false;
    };
  }, [target, candidates, active]);

  return { environmentId, listing, error, setListing };
}
