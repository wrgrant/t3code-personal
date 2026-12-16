import type { ReactNode } from "react";

import { useVoiceCallStore } from "../voice/voiceCallStore";
import { useShowDictationButton } from "./dictationButtonStore";

export { useShowDictationButton };

/**
 * The controls just left of Send, mounted in `ChatComposer` where upstream renders its dictation
 * mic: the mic only when Settings › Personal shows it and no call runs (the call holds the
 * microphone, and the call unit's Mute shows the same icon). The call button sits before the
 * model picker (`PersonalCallControl`).
 */
export function ComposerSendSideControls(props: {
  /** Upstream's dictation controls. */
  dictation: ReactNode;
}) {
  const showDictation = useShowDictationButton();
  const onCall = useVoiceCallStore((state) => state.phase !== "idle");
  return showDictation && !onCall ? props.dictation : null;
}
