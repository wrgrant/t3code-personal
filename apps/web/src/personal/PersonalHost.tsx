import { ThreadPeekHost } from "./peek/ThreadPeekDialog";
import { QuickThreadDialogHost } from "./quickThread/QuickThreadDialog";
import { SettleWhenDoneHost } from "./settleWhenDone/SettleWhenDoneHost";

/** Every fork-only overlay and watcher, mounted once in `routes/__root.tsx`. */
export function PersonalHost() {
  return (
    <>
      <QuickThreadDialogHost />
      <SettleWhenDoneHost />
      <ThreadPeekHost />
    </>
  );
}
