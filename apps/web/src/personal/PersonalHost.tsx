import { AgentNotesDialogHost } from "./agentNotes/AgentNotesDialog";
import { AgentRolesSync } from "./agents/AgentRolesSync";
import { SoulDialogHost } from "./agents/SoulDialog";
import { ThreadPeekHost } from "./peek/ThreadPeekDialog";
// Keeps typed answers to an agent's question through a reload; it installs on import.
import "./questionDrafts/keepQuestionDrafts";
import { QuickThreadDialogHost } from "./quickThread/QuickThreadDialog";
import { RowPartsSync } from "./sidebar/rowParts";
import { SettleWhenDoneSync } from "./settleWhenDone/SettleWhenDoneSync";
import { UpdateSwapBanner } from "./updateSwap/UpdateSwapBanner";
import { VimScrollHost } from "./vimScroll/VimScrollHost";
import { DesktopCallSync } from "./voice/DesktopCallSync";
import { VoiceCallHost } from "./voice/VoiceCall";
import { VoiceSettingsSync } from "./voice/VoiceSettingsSync";
import { WatchSync } from "./watch/WatchSync";
import { DecisionThreadsSync } from "./workItems/decisionThreadsStore";

/** Every fork-only overlay and watcher, mounted once in `routes/__root.tsx`. */
export function PersonalHost() {
  return (
    <>
      <AgentNotesDialogHost />
      <AgentRolesSync />
      <DecisionThreadsSync />
      <QuickThreadDialogHost />
      <RowPartsSync />
      <SettleWhenDoneSync />
      <SoulDialogHost />
      <ThreadPeekHost />
      <UpdateSwapBanner />
      <VimScrollHost />
      <VoiceCallHost />
      <VoiceSettingsSync />
      <DesktopCallSync />
      <WatchSync />
    </>
  );
}
