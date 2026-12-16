import type { ScopedThreadRef } from "@t3tools/contracts";

import type { ComposerControlSize } from "~/components/chat/ComposerControl";
import { ThreadToolsMenu } from "./threadTools/ThreadToolsMenu";
import { VoiceCallComposerUnit } from "./voice/VoiceCall";

/**
 * The fork control just left of the composer's model picker, mounted once in
 * `ComposerControlsBar`: the call unit (the call button, or a live call's controls), on a server
 * thread only, since a draft has nothing to call yet.
 */
export function PersonalCallControl(props: {
  routeKind: "server" | "draft";
  threadRef: ScopedThreadRef | null;
  size?: ComposerControlSize;
}) {
  return (
    <VoiceCallComposerUnit
      threadRef={props.routeKind === "server" ? props.threadRef : null}
      {...(props.size === undefined ? {} : { size: props.size })}
    />
  );
}

/**
 * The fork controls right of the composer's model picker, mounted once in `ComposerControlsBar`,
 * so a new one touches no upstream file.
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
