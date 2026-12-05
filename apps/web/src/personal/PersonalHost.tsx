import { ThreadPeekHost } from "./peek/ThreadPeekDialog";
import { QuickThreadDialogHost } from "./quickThread/QuickThreadDialog";
import { SettleWhenDoneSync } from "./settleWhenDone/SettleWhenDoneSync";
import { VimScrollHost } from "./vimScroll/VimScrollHost";

/** Every fork-only overlay and watcher, mounted once in `routes/__root.tsx`. */
export function PersonalHost() {
  return (
    <>
      <QuickThreadDialogHost />
      <SettleWhenDoneSync />
      <ThreadPeekHost />
      <VimScrollHost />
    </>
  );
}
