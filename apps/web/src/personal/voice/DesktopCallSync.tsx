import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { useThreadShell } from "~/state/entities";
import { type CallAnywhereConnection, connectCallAnywhere } from "./desktopCall";
import { useVoiceCallStore } from "./voiceCallStore";

/**
 * Mounted once in `PersonalHost`: in the desktop app, keeps the menu bar items and the pill in step
 * with the call and carries their clicks back. Renders nothing; in a browser it does nothing.
 */
export function DesktopCallSync() {
  const navigate = useNavigate();
  const threadRef = useVoiceCallStore((state) => state.threadRef);
  const title = useThreadShell(threadRef)?.title ?? "";
  const titleRef = useRef(title);
  const connection = useRef<CallAnywhereConnection | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop bridge is outside React; this connects it for the host's lifetime
  useEffect(() => {
    const bridge = window.personalCallAnywhere;
    if (bridge === undefined) return;
    connection.current = connectCallAnywhere(bridge, {
      threadTitle: () => titleRef.current,
      openThread: (ref) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ref.environmentId, threadId: ref.threadId },
        }),
    });
    return () => {
      connection.current?.dispose();
      connection.current = null;
    };
  }, [navigate]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a renamed thread changes no call state, so the snapshot is published again here
  useEffect(() => {
    titleRef.current = title;
    connection.current?.refresh();
  }, [title]);

  return null;
}
