import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { VoiceCallControl } from "../voice/VoiceCall";
import { useVoiceCallStore } from "../voice/voiceCallStore";
import { useShowDictationButton } from "./dictationButtonStore";

export { useShowDictationButton };

/**
 * The controls just left of Send, mounted in `ChatComposer` where upstream renders its dictation
 * mic: the mic only when Settings › Personal shows it and no call runs (the call holds the
 * microphone, and its pill's Mute shows the same icon), then the call button, right next to Send.
 */
export function ComposerSendSideControls(props: {
  /** The server thread the call button calls; null on a draft, which has nothing to call yet. */
  threadRef: ScopedThreadRef | null;
  /** Upstream's dictation controls. */
  dictation: ReactNode;
}) {
  const showDictation = useShowDictationButton();
  const onCall = useVoiceCallStore((state) => state.phase !== "idle");
  return (
    <>
      {showDictation && !onCall ? props.dictation : null}
      <VoiceCallControl threadRef={props.threadRef} />
    </>
  );
}
