import { AgentRolesSync } from "./agents/AgentRolesSync";
import { ThreadPeekHost } from "./peek/ThreadPeekDialog";
import { QuickThreadDialogHost } from "./quickThread/QuickThreadDialog";
import { SettleWhenDoneSync } from "./settleWhenDone/SettleWhenDoneSync";
import { DefaultToolsHost } from "./threadTools/DefaultToolsDialog";
import { UpdateSwapBanner } from "./updateSwap/UpdateSwapBanner";
import { VimScrollHost } from "./vimScroll/VimScrollHost";
import { WatchSync } from "./watch/WatchSync";

/** Every fork-only overlay and watcher, mounted once in `routes/__root.tsx`. */
export function PersonalHost() {
  return (
    <>
      <AgentRolesSync />
      <QuickThreadDialogHost />
      <SettleWhenDoneSync />
      <DefaultToolsHost />
      <ThreadPeekHost />
      <UpdateSwapBanner />
      <VimScrollHost />
      <WatchSync />
    </>
  );
}
