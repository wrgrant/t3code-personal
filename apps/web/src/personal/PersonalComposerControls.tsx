import type { ScopedThreadRef } from "@t3tools/contracts";

import type { ComposerControlSize } from "~/components/chat/ComposerControl";
import { ThreadToolsMenu } from "./threadTools/ThreadToolsMenu";
import { VoiceCallControl } from "./voice/VoiceCall";

/**
 * Every fork control in the composer's footer row, mounted once in `ComposerControlsBar`, so a
 * new one touches no upstream file.
 */
export function PersonalComposerControls(props: {
  threadRef: ScopedThreadRef | null;
  /** The thread's provider driver (`claudeAgent`, `codex`, …). */
  provider?: string;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  return (
    <>
      <ThreadToolsMenu {...props} />
      <VoiceCallControl
        threadRef={props.threadRef}
        {...(props.size === undefined ? {} : { size: props.size })}
        {...(props.hidden === undefined ? {} : { hidden: props.hidden })}
      />
    </>
  );
}
