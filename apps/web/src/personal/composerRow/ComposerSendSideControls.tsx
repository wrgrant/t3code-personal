import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { PendingToolsChip } from "../threadTools/PendingToolsChip";

import { useVoiceCallStore } from "../voice/voiceCallStore";
import { useShowDictationButton } from "./dictationButtonStore";

export { useShowDictationButton };

/**
 * Controls left of Send: the pending-tools chip while a change waits, and upstream's dictation mic
 * only when Settings › Personal shows it and no voice call is active.
 */
export function ComposerSendSideControls(props: {
  /** Upstream's dictation controls. */
  dictation: ReactNode;
  threadRef?: ScopedThreadRef | null;
}) {
  const showDictation = useShowDictationButton();
  const onCall = useVoiceCallStore((state) => state.phase !== "idle");
  return (
    <>
      <PendingToolsChip threadRef={props.threadRef ?? null} />
      {showDictation && !onCall ? props.dictation : null}
    </>
  );
}
