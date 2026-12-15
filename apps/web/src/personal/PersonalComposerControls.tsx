import type { ScopedThreadRef } from "@t3tools/contracts";

import type { ComposerControlSize } from "~/components/chat/ComposerControl";
import { ThreadToolsMenu } from "./threadTools/ThreadToolsMenu";

/**
 * Every fork control in the composer's footer row except the call button, mounted once in
 * `ComposerControlsBar`, so a new one touches no upstream file. The call button sits beside Send
 * (`composerRow/ComposerSendSideControls`).
 */
export function PersonalComposerControls(props: {
  threadRef: ScopedThreadRef | null;
  /** The thread's provider driver (`claudeAgent`, `codex`, …). */
  provider?: string;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  return <ThreadToolsMenu {...props} />;
}
