# Personal features

Fork-only features live here so upstream merges stay clean. Each feature owns its folder and
touches upstream files only at the hook points listed below. Keep each hook to a line or two, and
never edit translation catalogs (`src/i18n/translations/*.json`) or `packages/contracts`: English
renders from source, and those files conflict on every upstream sync.

| Feature          | Hook points                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quickThread`    | `appInit.tsx` (installs its `chat.new` scope after upstream's), `routes/__root.tsx` (mounts `PersonalHost`, which holds every personal overlay and watcher)                                                                                                                                                                                     |
| `sidebar`        | `QUIET_SIDEBAR` guards in `Sidebar.tsx`, `sidebar/SidebarThreadRow.tsx`, `SidebarThreadHeader.tsx`, `SidebarChrome.tsx`; `QuietRowTrailing` and `QuietConversationJoin` render inside the row; `ThreadWorkingDot` in `ThreadStatusIndicators.tsx`; the `rule` shelf variant in `SidebarListMarkers.tsx` and `ui/collapsible-section-header.tsx` |
| `commandPalette` | `CommandPalette.tsx` calls `filterPersonalPaletteGroups` (threads first, numbered recents, attention filters), `handlePersonalPaletteKeyDown` (digits, Tab for commands, Ctrl+N/P) and `personalPalettePlaceholder`, and mounts `ThreadTools`; `CommandPalette.logic.ts` carries the `threadAttention` and `quickJump` item fields              |
| `settleWhenDone` | `PersonalHost` runs the watcher; `Sidebar.tsx` adds the menu item with `.flatMap(withSettleWhenDoneMenuItem(threadRef))` and claims the choice with `handleSettleWhenDoneChoice`; `CommandPalette.tsx` pushes `useSettleWhenDonePaletteItem`; `QuietRowTrailing` shows the mark                                                                 |
| `peek`           | `PersonalHost` mounts the dialog and listens for Option-click / Option+Enter on sidebar rows (no upstream edits); `CommandPalette.tsx` passes the highlighted item to `handlePersonalPaletteKeyDown`, which peeks on Option+Enter. The dialog embeds upstream's `ChatView` the way `WorkflowThreadPane` does                                    |
| `notifications`  | `ThreadNotificationCoordinator.tsx` gates `present` with `notifiesPersonally`: a finished thread never toasts, pops up or chimes; one that needs input still does                                                                                                                                                                               |

The same rule holds outside the web app. `apps/server/src/personal/attentionOnlyPush.ts` (hooked in
`relay/AgentAwarenessRelay.ts`) publishes a finished thread as the clear state, so phones get no
"completed" push. `apps/desktop/scripts/personal/launch-command.mjs` (hooked in
`dev-electron.mjs`) starts dev Electron as its own responsible process, so macOS grants it the
microphone.

An upstream export that only upstream's replaced UI calls keeps its code and gets a one-line
`/** @public … */` tag, so Knip passes without deleting upstream code a sync would bring back.

Tests for these features live beside them and are the ones `sync_upstream.py` runs. Upstream's own
sidebar and palette tests assume upstream's behavior and are not part of the sync check.

## Wish list

- **Work ledger** for orchestrator threads: a per-thread list of deliverables (PRs, research,
  decisions) with short ids and status. The agent keeps it through `ledger_*` tools, it shows as a
  collapsible strip above the composer, and every turn re-sends it to the agent. Store it in its
  own SQLite file so upstream migrations and a Nightly rollback stay clean.
- Ctrl+D / Ctrl+U to scroll the thread, vim style.
- Vim mode in the composer.
- Settle-when-done on the server (today it runs in the client).
