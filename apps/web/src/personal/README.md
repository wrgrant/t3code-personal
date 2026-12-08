# Personal features

Fork-only features live here so upstream merges stay clean. Each feature owns its folder and
touches upstream files only at the hook points listed below. Keep each hook to a line or two, and
never edit translation catalogs (`src/i18n/translations/*.json`) or `packages/contracts`: English
renders from source, and those files conflict on every upstream sync.

| Feature          | Hook points                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quickThread`    | `appInit.tsx` (installs its `chat.new` scope after upstream's), `routes/__root.tsx` (mounts `PersonalHost`, which holds every personal overlay and watcher)                                                                                                                                                                                                                                                                                                                                                                       |
| `sidebar`        | `QUIET_SIDEBAR` guards in `Sidebar.tsx`, `sidebar/SidebarThreadRow.tsx`, `SidebarThreadHeader.tsx`, `SidebarChrome.tsx`; `QuietRowTrailing` and `QuietConversationJoin` render inside the row; `ThreadWorkingDot` in `ThreadStatusIndicators.tsx`; the `rule` shelf variant in `SidebarListMarkers.tsx` and `ui/collapsible-section-header.tsx`                                                                                                                                                                                   |
| `commandPalette` | `CommandPalette.tsx` calls `filterPersonalPaletteGroups` (threads first, numbered recents, attention filters), `handlePersonalPaletteKeyDown` (digits, Tab for commands, Ctrl+N/P), `personalPalettePlaceholder` and `usePersonalPaletteItems` (every personal action), and mounts `ThreadTools`; `CommandPalette.logic.ts` carries the `threadAttention`, `quickJump` and `threadActivityAt` item fields; `CommandPaletteResults.tsx` renders `ThreadActivityHint` (a thread row's last activity as an age, exact time on hover) |
| `settleWhenDone` | The server watches and settles (see below); `PersonalHost` mounts `SettleWhenDoneSync`, which mirrors the server's armed list; `Sidebar.tsx` adds the menu item with `.flatMap(withSettleWhenDoneMenuItem(threadRef))` and claims the choice with `handleSettleWhenDoneChoice`; the palette item comes through `usePersonalPaletteItems`; `QuietRowTrailing` shows the mark                                                                                                                                                       |
| `watch`          | The server keeps the list and clears a thread's watch when it is settled, archived or deleted (see below); `PersonalHost` mounts `WatchSync`, which mirrors it; `Sidebar.tsx` adds the menu item with `.flatMap(withWatchMenuItem(threadRef))` and claims the choice with `handleWatchChoice`; the palette item comes through `usePersonalPaletteItems`; `QuietRowTrailing` draws the ring and big green dot; `ThreadStatusIndicators.tsx` renders the palette's done dot as `PaletteDoneDot`                                     |
| `peek`           | `PersonalHost` mounts the dialog and listens for Option-click / Option+Enter on sidebar rows (no upstream edits); `CommandPalette.tsx` passes the highlighted item to `handlePersonalPaletteKeyDown`, which peeks on Option+Enter. The dialog embeds upstream's `ChatView` the way `WorkflowThreadPane` does                                                                                                                                                                                                                      |
| `vimScroll`      | `PersonalHost` mounts a window key listener: Ctrl+D / Ctrl+U scroll the thread half a page (Mac only; outside text fields, except the composer in vim normal mode). No upstream edits                                                                                                                                                                                                                                                                                                                                             |
| `composerVim`    | `ComposerPromptEditorTiptap.tsx` adds `ComposerVimExtension` to the editor's extensions; the "Toggle composer vim mode" palette item comes through `usePersonalPaletteItems`. Esc in insert mode enters normal mode only after the composer's own Esc (menus, suggestion, held send) declines it; Esc in normal mode passes through to the chat                                                                                                                                                                                   |
| `notifications`  | `ThreadNotificationCoordinator.tsx` gates `present` with `notifiesPersonally`: a finished thread never toasts, pops up or chimes; one that needs input still does                                                                                                                                                                                                                                                                                                                                                                 |
| `workItems`      | `ChatView.tsx` mounts `WorkItemsStrip` above `ChildThreadApprovals`, over the composer. Server side, see Work items below                                                                                                                                                                                                                                                                                                                                                                                                         |
| `threadTools`    | `ComposerControlsBar.tsx` mounts `ThreadToolsMenu` (switches for this thread's MCP servers, each marked default or override, and a "Default tools…" link) beside the model picker; the palette's "Thread tools…" submenu (`commandPalette/ThreadTools.tsx`) shares its `useThreadToolSwitches` hook. `PersonalHost` mounts the defaults screen and `usePersonalPaletteItems` adds "Default tools…". Server side, see below                                                                                                        |
| `updateSwap`     | `PersonalHost` mounts `UpdateSwapBanner` (no other upstream edits). Server side, `server.ts` adds `UpdateSwapHttp.layer` to the routes; see Update swap below                                                                                                                                                                                                                                                                                                                                                                     |

Message search lists threads found through their messages newest first, by their latest matching
message, in Cmd+K and the sidebar. The ranking lives in `packages/shared/src/personal/messageSearchRecency.ts`
(exported as `@t3tools/shared/personal/messageSearchRecency`). Hooks: `CommandPaletteThreadItems.tsx`
and `Sidebar.tsx` call `rankMessageMatchesNewestFirst`; `SidebarThreadRow.tsx`'s search result row shows
the matching message's age; server side, `orchestration-v2/ThreadSearch.ts` picks each thread's newest
matching message as its snippet and orders by it before the limit cuts (agents' `searchThreads` keeps
relevance order).

The same rule holds outside the web app. `apps/server/src/personal/attentionOnlyPush.ts` (hooked in
`relay/AgentAwarenessRelay.ts`) publishes a finished thread as the clear state, so phones get no
"completed" push. `apps/server/src/personal/settleWhenDone.ts` (one line in `server.ts`'s routes, and
`http.ts` exports `authenticateRawRouteWithScope`) keeps armed threads in
`<stateDir>/personal/settle-when-done.json`, serves `/api/personal/settle-when-done`, and sends
`thread.settle` when an armed run completes with nothing pending, with or without a window open. `apps/server/src/personal/watch.ts` (one line in `server.ts`'s routes) keeps watched threads in
`<stateDir>/personal/watched-threads.json`, serves `/api/personal/watch`, and drops a thread's watch
on its `thread.settled`, `thread.archived` or `thread.deleted` event, with or without a window open. `apps/desktop/scripts/personal/launch-command.mjs` (hooked in
`dev-electron.mjs`) starts dev Electron as its own responsible process, so macOS grants it the
microphone.

Thread tools (`apps/server/src/personal/threadTools`) switch the MCP servers a provider loads
itself (Claude's config, claude.ai connectors, `--chrome`; Codex's stdio servers) per thread. A
thread's switches ride in upstream's `toolOverrides.mcpServers` as `<id>` or `<id>/<tool>`, so they
persist, sync and restart sessions like T3's own server switches. `<state>/personal/thread-tools.json`
holds per-server defaults (`"off"` = opt-in) and the servers each provider reported. William sets
the defaults on the "Default tools…" screen, which reads and writes them through
`/api/personal/thread-tools/defaults` (`threadTools/http.ts`) on the open thread's environment, or
on the first connected fork server when no thread is open. A default applies to every thread
without its own switch, running ones included, on their next turn. Before saving an "off", the
screen lists the open, unsettled threads following the default whose newest 400 turn items called
that server (`dynamic_tool` items named `mcp__<server>__…` or `<codexName>.…`); "Keep it on for
these" gives each idle one its own "on" switch first. A working thread is skipped, since changing
its switches would end its turn. The agent tool `thread_tools` sets the same defaults. Hooks:
`mcp/resolveAgentTools.ts` (`withThreadNativeBlocks`, `withNativeServerRows`),
`server.ts` (`ThreadToolsHttp.layer` in the routes), `ClaudeAdapterV2.ts` (`withClaudeNativeBlocks`
deny rules, `recordClaudeInit`), `CodexAdapterV2.ts`
(`codexNativeBlockConfig`), `McpHttpServer.ts` (the `thread_tools` agent tool and the store), the
`nativeBlocks` field on `McpProviderSessionTools` in `packages/provider-core`, and
`provider/agentContextBudget.json` for the extra tool.

## Maintenance budget

Every line the fork changes in an upstream file is a conflict on some future upstream sync.
`scripts/personal/footprint.ts` measures that footprint: it diffs the merge base with
`origin/main` against your changes and counts added plus deleted lines in every file outside a
`personal/` folder (and outside fork-only files such as `bin/t3-items`). The pre-commit hook runs
it with `--staged`. It fails when a file goes over its allowance in
`scripts/personal/footprint-budget.json`, when an upstream file changes with no entry, or when a
forbidden path (`packages/contracts/**`, translation catalogs) is touched beyond its recorded
exception. Today's contracts edits from work-item decision cards are those exceptions; they can
only shrink. Translation catalogs have none: fork strings, upstream-file hooks included, render
their English from source through `gt`.

Run `node scripts/personal/footprint.ts` for the table (largest first: lines, added, deleted,
budget, file), `--json` for scripts, and `--tighten` after a cleanup to lower every allowance to
today's actual so the gain locks in.

A fork feature, in order of preference:

1. lives in fork-only routes, toolkits and mounts (`PersonalHost`, `/api/personal/*`, MCP
   toolkits), with no upstream edits;
2. reaches an upstream file through a one- or two-line hook listed in the table above;
3. never puts logic inside upstream core files (orchestration, contracts);
4. when it needs a real seam in core, proposes a small, generic upstream PR that adds the seam.
   That PR is outward-facing, so it is William's call.

When the check fails, move the logic into `personal/` behind a hook. If the change truly belongs
in the upstream file, raise its allowance in the same commit and say why in the commit message.

An upstream export that only upstream's replaced UI calls keeps its code and gets a one-line
`/** @public … */` tag, so Knip passes without deleting upstream code a sync would bring back.

Tests for these features live beside them and are the ones `sync_upstream.py` runs. Upstream's own
sidebar and palette tests assume upstream's behavior and are not part of the sync check.

## Work items

Each thread has a list of work items in flight (W1, W2, and so on) for PRs, deliverables and
decisions. Agents keep the list with the `item_add`, `item_update` and `item_list` MCP tools. William
sees it in the strip above the composer and can mark items done or dropped there. Before an ordinary
turn goes to the provider, the server appends a `<state-of-play>` block covering open
items, what is waiting on William, and what closed since the last turn. If
`T3_PERSONAL_TURN_CONTEXT_CMD` is set, the server runs it with the thread id (2-second timeout,
failures ignored) and adds its stdout to the block. Assigning an item to another thread wakes that
thread, a `done` wakes the thread that requested it, and `wakeAt` wakes the owner thread at that
time. The outbox survives restarts. Wakes accumulate while a thread is busy. When it becomes
available, one digest gives it the current assignments, deadlines and requester completions.

Items also follow events. When a run of an item's `workerThreadId` thread completes, fails or is
interrupted, an item in `worker on it` gets a note line ("worker finished 14:02") and its owner
wakes to verify and close it. When T3 syncs the pull request an item's `prUrl` names (its own
pull request watch or projection sync; nothing polls the host for this), a merge notes the item and
wakes the owner to close it, and checks that start failing set the item to `blocked`, note it and
wake the owner. An event that changes nothing wakes no one: a run already seen, a thread working
its own item, an item not in `worker on it` (for runs), a closed item, or one already blocked. These
wakes join the same outbox and coalescing as the others. One event wakes with one line
("Worker finished W3 Ship the login fix. Verify the work, then close or update the item."), and
every wake's notification summary names the item and the event, so the owner thread shows it as
one quiet row rather than a message bubble. The contract's wake reasons have no event kind, so an
event rides as an assignment from `event:<kind>` (`eventRules.ts`).

Use `t3_request_decision` in the owning thread with an item ref or ID, a question, a
recommendation and optional choices. The card stays open through later turns and restarts. The
answer queues a follow-up and closes the same item revision. Dismissing the card leaves the item open.

Items live in `<stateDir>/personal-work-items.sqlite` (WAL, busy timeout), never in
`statev2.sqlite`. The code is in `apps/server/src/personal/workItems/`. Server hook points:

- `server.ts` adds `WorkItems.layer` to `layerRuntimeCoreDependenciesBase`, which opens the store
  and checks for wakes every 5 s, and `WorkItemsHttp.layer` to the routes (`/api/personal/work-items`,
  which the strip calls). That layer also starts `events.ts`, which follows the orchestrator's
  `run.updated` and `thread.pull-request-link-updated` events.
- `mcp/McpHttpServer.ts` registers `WorkItemsToolkit` beside `layerTools`, so upstream's
  agent-context budget still measures only upstream's tools.
- `orchestration-v2/ProviderTurnStartService.ts` wraps `userText` in `WorkItems.withTurnContext`.
- `knip.jsonc` lists `src/personal/workItems/cli.ts` as a server entry.

Code outside T3, such as ea-jobs and a calendar sync, uses `bin/t3-items` (run with node 23 or
later; it can be symlinked onto `PATH`). It writes the same file through the same rules as the
tools. An `add` queues a wake for the owner thread (unless `--no-wake`), and the running server
picks it up on its five-second check when the destination is available, by the same path the tools'
wakes take. Output is JSON on stdout.
Errors go to stderr as `{"error":{"code","message"}}`, with exit code 1, or 2 for usage errors.

```sh
bin/t3-items add --thread <ownerThreadId> --title "Call Sam back" --requester ea-jobs \
  --status "waiting on William" --note "From the 9am say" --wake 2026-12-06T09:00:00-08:00 --link https://example.com
bin/t3-items update W2 --thread <ownerThreadId> --status done        # --wake "" clears a wake
bin/t3-items get W2 --thread <ownerThreadId>
bin/t3-items list --thread <ownerThreadId> --all
bin/t3-items list --wakes                                           # every thread's items with a wake
```

By default the CLI uses `$T3_WORK_ITEMS_DB`, or else `${T3CODE_HOME:-~/.t3}/userdata/personal-work-items.sqlite`,
which is the live server's `<stateDir>` (`--base-dir ~/.t3`). Pass `--db` to use another file.
Readers may rely on the `work_items` table and its `id`, `owner_thread_id`, `seq`, `title`, `status`
and `wake_at` columns. `wake_at` holds epoch milliseconds, and the ref is `W` followed by `seq`.

## Update swap

When the fork server has a newer build staged (a passing upstream sync or a merged fix runs
`t3_personal_server.py build`), a small banner at the top of the window offers one button. It
runs the tool's `restart --max-wait 7200` with `T3_PERSONAL_SWAP_CLICKED=1`, the only swap the tool
allows (agents only stage builds). The tool hands itself to launchd, waits until no provider
turn is running, swaps the slot and restarts. New turns are not held while it waits; Cancel stops
the wait. Once the server comes back on the requested sha, the window that clicked reloads once
and says "Updated to <sha>". A failure shows the tool's error, and says when it rolled back.

`apps/server/src/personal/updateSwap/` serves `GET /api/personal/update` and `POST
/api/personal/update/{swap,cancel}`, and keeps the swap in `<stateDir>/personal/update-swap.json`
so the restarted server can report it. It reads progress from the deploy-once job's log. A dev
server can point every outside path at fakes: `T3_PERSONAL_SERVER_SLOTS` (slot dir with
`state.json`), `T3_PERSONAL_SERVER_LIVE` (the live symlink), `T3_PERSONAL_SWAP_CMD` (must print
`log: <file>` and return; the job appends "restarted on", "error: ..." and "exit N" to that file)
and `T3_PERSONAL_SWAP_CANCEL_CMD`.

The dev Electron window needs no restart from the banner. Its web code comes from the live
checkout's Vite server and its main process from `vp pack --watch` there, and `dev-electron.mjs`
relaunches the app when that rebuild lands. Both happen when the sync moves the live checkout,
before the swap; the reload after the swap only brings the window onto the new server.

## Fork routes and William's configuration

Fork features call their `/api/personal/*` routes through `environmentRequest.ts`, never with
their own `fetch`. `requestEnvironmentRoute` sends the request to the environment that owns the
thread, at that connection's own `httpBaseUrl`, with its own credentials: the cookie, a bearer
token, or a DPoP proof (signed, renewed and retried by upstream's
`executeConnectedEnvironmentHttpRequest`). An app-wide route, such as the update pill's, goes to
the first connected environment that answers it (`requestFirstAnswering`), this machine's own
first. Server side, a fork route admits its caller with `authenticateRawRouteWithScope`, which
accepts all three.

William's window has no local environment (`localEnvironmentEnabled: false` in its
`desktop-settings.json`). It reaches the live fork server at `127.0.0.1:3773` as a saved
connection paired with this device's DPoP key, so nothing it shows comes from a "primary"
environment, and a feature that passes in a dev instance can still be missing there. Check every
fork feature in that configuration before calling it done:

```sh
(cd apps/server && vp pack) && (cd apps/desktop && vp pack) && node apps/desktop/scripts/ensure-electron-runtime.mjs
node apps/desktop/scripts/personal/remote-env-check.mjs --out <dir>
```

The script starts a second fork server (its own home, fake build slots, Replay (dev) provider), a
web dev server, and dev Electron with the local environment off, its own `HOME` and a mock
keychain, so it never meets the live window. It pairs Electron to the server through the UI,
prints the connection kind (`dpop-access-token`), checks that the work items strip and the update
pill appear, saves a screenshot, and stops everything. Extend its checks when a new feature calls a
fork route. It launches Electron directly: `dev-electron.mjs` would take over `t3code-dev://`
links from the live window.
