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
| `workItems`      | `ChatView.tsx` mounts `WorkItemsStrip` above `ChildThreadApprovals`, over the composer. Server side, see Work items below                                                                                                                                                                                                                       |

The same rule holds outside the web app. `apps/server/src/personal/attentionOnlyPush.ts` (hooked in
`relay/AgentAwarenessRelay.ts`) publishes a finished thread as the clear state, so phones get no
"completed" push. `apps/desktop/scripts/personal/launch-command.mjs` (hooked in
`dev-electron.mjs`) starts dev Electron as its own responsible process, so macOS grants it the
microphone.

An upstream export that only upstream's replaced UI calls keeps its code and gets a one-line
`/** @public … */` tag, so Knip passes without deleting upstream code a sync would bring back.

Tests for these features live beside them and are the ones `sync_upstream.py` runs. Upstream's own
sidebar and palette tests assume upstream's behavior and are not part of the sync check.

## Work items

Each thread has a list of work items in flight (W1, W2, and so on) for PRs, deliverables and
decisions. Agents keep the list with the `item_add`, `item_update` and `item_list` MCP tools. William
sees it in the strip above the composer and can mark items done or dropped there. Before each turn
goes to the provider, the server appends a `<state-of-play>` block to the turn's text: the open
items, what is waiting on William, and what closed since the last turn. If
`T3_PERSONAL_TURN_CONTEXT_CMD` is set, the server runs it with the thread id (2-second timeout,
failures ignored) and adds its stdout to the block. Assigning an item to another thread wakes that
thread, a `done` wakes the thread that requested it, and `wakeAt` wakes the owner thread at that
time. Wakes are queued in the store, so they survive restarts.

Items live in `<stateDir>/personal-work-items.sqlite` (WAL, busy timeout), never in
`statev2.sqlite`. The code is in `apps/server/src/personal/workItems/`. Server hook points:

- `server.ts` adds `WorkItems.layer` to `layerRuntimeCoreDependenciesBase`, which opens the store
  and checks for wakes every 5 s, and `WorkItemsHttp.layer` to the routes (`/api/personal/work-items`,
  which the strip calls).
- `mcp/McpHttpServer.ts` registers `WorkItemsToolkit` beside `layerTools`, so upstream's
  agent-context budget still measures only upstream's tools.
- `orchestration-v2/ProviderTurnStartService.ts` wraps `userText` in `WorkItems.withTurnContext`.
- `knip.jsonc` lists `src/personal/workItems/cli.ts` as a server entry.

Code outside T3, such as ea-jobs and a calendar sync, uses the CLI. It writes the same file
through the same rules as the tools. An `add` queues a wake for the owner thread (unless
`--no-wake`), and the running server sends it within about 5 s. Output is JSON on stdout. Errors go
to stderr as `{"error":{"code","message"}}`, with exit code 1, or 2 for usage errors.

```sh
node apps/server/src/personal/workItems/cli.ts add --owner <threadId> --title "Call Sam back" \
  --requester william --status "waiting on William" --url https://example.com --wake-at 2026-12-06T09:00:00-08:00
node apps/server/src/personal/workItems/cli.ts update W2 --owner <threadId> --status done
node apps/server/src/personal/workItems/cli.ts get <itemId>
node apps/server/src/personal/workItems/cli.ts list --wakes          # every thread's items with a wakeAt
node apps/server/src/personal/workItems/cli.ts list --owner <threadId> --all
```

By default the CLI uses `$T3_WORK_ITEMS_DB`, or else `${T3CODE_HOME:-~/.t3}/userdata/personal-work-items.sqlite`.
Pass `--db` to use another file. The strip works over cookie and bearer connections. It stays
hidden over T3 Connect (DPoP).

## Wish list

- Ctrl+D / Ctrl+U to scroll the thread, vim style.
- Vim mode in the composer.
- Settle-when-done on the server (today it runs in the client).
- Work items from events: update an item when its worker thread finishes or its PR merges or
  fails checks, and wake the owner only when a decision is needed. Show a wake as one quiet row.
