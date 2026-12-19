# T3 Personal: engineering doc

This is the fork's engineering doc and the index of its features. Fork features live in
`personal/` folders so upstream syncs stay clean, and reach upstream files only at the hooks
listed here. Each feature below says what it does, where it hooks, why it hooks there rather than
somewhere cheaper, and, for an edit to upstream core, why core.

The doc is enforced. `scripts/personal/footprint.ts` (run on every commit) fails when a file in
`scripts/personal/footprint-budget.json` names a feature with no entry here, when an entry's
`Files:` line leaves out a budgeted file or names one that doesn't exist, and when a feature lists
no files. A change that touches an upstream file therefore updates this doc in the same commit.

## Hook patterns

Pick the cheapest pattern that works. Each costs one or two lines in an upstream file.

- **Mount point.** One element in an upstream render tree, under which the fork mounts what it
  likes. `routes/__root.tsx` renders `<PersonalHost />` once; every personal overlay, dialog,
  watcher and key listener mounts inside it, so adding one touches no upstream file.
- **Filter call.** Upstream computes a value inline; the fork passes it through one function on
  its way out. `CommandPalette.tsx` hands its search groups to `filterPersonalPaletteGroups`, which
  reorders and filters them in `personal/commandPalette/paletteGroups.ts`.
- **Guarded swap.** Upstream's code stays; a constant picks the fork's version beside it.
  `QUIET_SIDEBAR` (`personal/sidebar/quietSidebar.ts`, always `true`) guards each quiet-sidebar
  change in `Sidebar.tsx` and its row and header components, so a sync conflict shows both
  versions side by side and turning the guard off restores upstream.
- **Server Layer or event subscription.** A fork service is an Effect `Layer` added with one line
  in `server.ts` (`PersonalWatch.layer`, `WorkItemsHttp.layer`), and reacts to the orchestrator by
  subscribing to `engine.streamDomainEvents` (`personal/watch.ts`) rather than editing the code
  that emits the events.
- **No-op seam.** When none of these exists, add one line in core that calls a fork-registered
  handler and does nothing when none is registered, for example
  `const userText = yield* WorkItems.withTurnContext(threadId, skip, text)` in
  `ProviderTurnStartService.ts`. Keep the seam generic (named for what it lets you do, not for the
  fork feature), so it could go upstream as a small PR.

## Shape new features like extensions

Where it fits, build a feature as one of the shapes upstream's host-extension PR (#34534)
offers: a command (palette item), an agent tool, a menu item, a status item, a panel, or an event
handler. The fork's existing ones already are: palette items through `usePersonalPaletteItems`,
agent tools as fork MCP toolkits (`WorkItemsToolkit`, `thread_tools`), menu items through
`withWatchMenuItem`, panels mounted by `PersonalHost`, handlers on `streamDomainEvents`. If that
extension system ever merges, moving onto it is rewiring, not rewriting.

## Features

### `personalHost`

The single mount point for every personal overlay, dialog and watcher in the web app.

- **Hooks:** `routes/__root.tsx` imports and renders `<PersonalHost />` (two lines).
- **Why there:** the root route renders in every window, so one mount reaches every screen and
  later features mount inside `PersonalHost.tsx` with no upstream edit.
- **The composer's mount:** `chat/ComposerControlsBar.tsx` renders `<PersonalCallControl />`
  just before the model picker (the call unit) and `<PersonalComposerControls />` just after it
  (thread tools); every fork composer control mounts inside one of the two.

Files: `apps/web/src/personal/PersonalHost.tsx`, `apps/web/src/personal/PersonalComposerControls.tsx`, `apps/web/src/routes/__root.tsx`, `apps/web/src/components/chat/ComposerControlsBar.tsx`

### `quickThread`

Command-N opens a quick-thread dialog (project, model, prompt) instead of upstream's new chat.

- **Hooks:** `AppRoot.tsx` calls `installQuickThreadCommands` after upstream installs its
  `chat.new` scope; `PersonalHost` mounts the dialog.
- **Why there:** keybinding scopes resolve in install order, so the fork's scope must install
  right after upstream's to take Command-N; there is no keybinding registry to add to.

Files: `apps/web/src/personal/quickThread/`, `apps/web/src/AppRoot.tsx`

### `sidebar`

The quiet sidebar: plainer rows, a working dot, Pinned and Active shelves drawn as rules.

- **Hooks:** `QUIET_SIDEBAR` guards in `Sidebar.tsx`, `sidebar/SidebarThreadRow.tsx` and
  `SidebarThreadHeader.tsx` (`quietSidebar.css` sets the footer's spacing); `QuietRowTrailing` and
  `QuietConversationJoin` render inside the row (and inside the Agents shelf's active row); `ThreadWorkingDot` in
  `ThreadStatusIndicators.tsx`; a `completion` flag on the status pill in `Sidebar.logic.ts`; the
  `rule` shelf variant in `SidebarListMarkers.tsx` and `ui/collapsible-section-header.tsx`; extra
  thread states in the shared test fixture `test/fakeEnvironment.ts`.
- **Why there:** the sidebar's layout is inline JSX with no slots, so the guarded swap keeps
  upstream's markup beside the fork's; the shelf variant extends upstream's header rather than
  copying it.
- **The row is a layout preset.** `personal/sidebar/rowLayout.ts` holds the quiet row as a
  layout on upstream's row-layout model (Settings › Appearance, `sidebarRowLayout`, the agents'
  `t3_theme_set`): the title, a remote environment's chip, terminals and issues, then `time`, which
  the quiet row draws as `QuietRowTrailing` (age, working dot, needs-you icon, settle on hover).
  The rest is hidden. The preset itself lives in `packages/shared/src/personal/rowParts.ts` and
  places the fork's `age` and `quietStatus` parts (`rowParts` below) where `time` was. It wraps
  upstream's layout helpers with that preset as their defaults, and
  `sidebar/sidebarRowLayout.ts` re-exports it in place of client-runtime's, so the sidebar,
  Settings' editor and its Reset all treat it as the default. The preset draws the one-line quiet
  row (`drawsQuietRow` in `Sidebar.tsx`); any other layout draws upstream's cards, and the slim
  row's project icon follows `projectIcon`.
- **Hidden work shows on its row:** a row, and an Agents shelf row, shows working while a
  delegated task, subagent, side chat or workflow step under it (at any depth) has a running turn.
  It is the same solid Working dot as the thread's own turn; only its label differs, "Working" or
  "Subagents working" when only that hidden work runs. A thread that
  ended its own turn to wait on its `delegate_task` workers is parked at idle (its pending
  `subagent` tasks hold it), which upstream calls "waiting" and the quiet sidebar draws as nothing;
  `remoteWorking` stays off for it because its own runtime is idle (`ownState`). `rowStatus.ts`
  shows it as working.
- **Row status corrections:** rows (`useQuietRow` in `SidebarThreadRow.tsx`), collapsed
  group headings (`personalThreadStatus` in `SidebarThreadGroup.tsx`, which picks a group's most
  urgent member), Agents shelf rows and Cmd+K (the glyph in `ThreadStatusIndicators.tsx`, the
  attention filter in `CommandPaletteThreadItems.tsx`) all take their status through
  `personal/sidebar/rowStatus.ts`: the running workers above, and an open decision card as upstream's
  input status and icon (an approval still ranks first). `rowStatus.test.ts` covers the rules;
  `QuietSidebar.browser.test.tsx` covers a parked parent and a card thread on a row, the Agents
  shelf and Cmd+K.
- **Core edits:** `client-runtime` `threadShell.ts` adds those ancestors to `remoteWorkAtom`, the
  set upstream already uses to mark a parent working while its task on a linked environment runs,
  so the rows, shelves, inbox and phone all read one flag (`remoteWorking`); `models.ts` corrects
  that field's comment. A web-only hook would need one per surface, and the counts and sections
  would disagree with the rows.

Files: `apps/web/src/personal/sidebar/`, `apps/web/src/components/sidebar/sidebarRowLayout.ts`, `apps/web/src/components/sidebar/SidebarThreadGroup.tsx`, `apps/web/src/components/CommandPaletteThreadItems.tsx`, `packages/client-runtime/src/state/threadShell.ts`, `packages/client-runtime/src/state/models.ts`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/Sidebar.logic.ts`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `apps/web/src/components/sidebar/SidebarThreadHeader.tsx`, `apps/web/src/components/sidebar/SidebarListMarkers.tsx`, `apps/web/src/components/ui/collapsible-section-header.tsx`, `apps/web/src/components/ThreadStatusIndicators.tsx`, `apps/web/test/fakeEnvironment.ts`, `apps/web/src/components/Sidebar.browser.test.tsx`, `apps/web/src/components/Sidebar.search.browser.test.tsx`

### `rowParts`

The fork's pieces of a thread row are parts William drags in upstream's row editor, on the desktop
(Settings › Appearance) and the phone (Settings › Thread rows): **Time** (`age`, the age alone),
**Quiet status** (`quietStatus`: the working dot, the needs-you, approval or request icon, the
unread dot, the watch mark and settle-when-done mark, Settle on hover), **Divider** (`divider`, a
thin vertical rule), **Open work items** (`openWorkItems`, the thread's open item count, a
trial) and **Pin** (`pinned`, a pinned thread's pin). The quiet preset is `title`, the environment chip, terminals, issues, a spacer, `age` and
`quietStatus`, with upstream's `time` and `pinned` hidden, and draws exactly the old one-line row.
The phone's quiet status always takes a fixed 14 pt slot, empty or not, so the time lines up in one
column; the desktop's already has a 24 px slot. In a row that shows the quiet status, the pin shows
only where `pinned` is placed (`ownsPin`), as the desktop's quiet sidebar already hides it; a stock
row keeps upstream's trailing pin. Any other
layout draws upstream's cards, with the fork's parts in them. A layout saved before the parts
existed gets them hidden (`withPersonalPartsHidden`), so an arranged row never shows its age twice.
The phone's Thread rows page adds "Use the quiet row", which saves the preset; Reset still returns
the phone's own default.

- **Hooks:** `packages/shared/src/sidebarRowLayout.ts` spreads `PERSONAL_ROW_ITEM_IDS` into
  upstream's item ids (so the agents' `t3_theme_set` validator accepts and requires them), hides
  them in the stock layout and appends their line to the agents' guide. Client-runtime's
  `threadRowLayout.ts` spreads their labels (`client-runtime/src/personal/rowParts.ts`) into
  `SIDEBAR_ROW_ITEMS`, and its resolver places any item no default mentions in Hidden, so a new
  part shows in every editor, including the phone's own default. Web: `SidebarThreadRow.tsx`'s
  item switch hands unknown ids to `personalRowItemNode` (`personal/sidebar/rowParts.tsx`) with the
  quiet row's props, and a shown quiet status keeps upstream's status out of the corner;
  `SidebarRowLayoutRow.tsx` spreads in the chips' icons; `PersonalHost` mounts `RowPartsSync`,
  which polls the work index while `openWorkItems` is shown. Phone: `thread-list-items.tsx` gives
  the row's content a `personal` field (status, unread, icon) and hands unknown ids to
  `personalThreadRowItemNode` (`apps/mobile/src/personal/rowParts/`), and a shown quiet status
  keeps upstream's status out of the trailing slot, and `ownsPin` keeps upstream's trailing pin out
  where the part owns it; `SettingsThreadRowsRouteScreen.tsx` mounts
  `QuietRowPreset`; `AgentsSection` runs the work-index poll.
- **Why there:** upstream's part list is a closed `as const` list read by the validator, both
  editors and both renderers, with no registry; a spread at each list is the smallest extension.
  Contracts stay untouched: layouts are stored as plain strings.
- **Core edits:** client-runtime's `threadRowLayout.ts` (the label spread, and the resolver's
  generic "unplaced items start hidden" rule, which upstream could take as is).
- **Tests:** `personal/sidebar/rowLayout.test.ts` (the preset, old saved layouts, rearranged parts,
  the validator and the phone's default).

Files: `apps/web/src/personal/sidebar/`, `apps/mobile/src/personal/rowParts/`, `packages/client-runtime/src/personal/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `packages/shared/src/sidebarRowLayout.ts`, `packages/client-runtime/src/threadRowLayout.ts`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `apps/web/src/components/settings/SidebarRowLayoutRow.tsx`, `apps/mobile/src/features/threads/thread-list-items.tsx`, `apps/mobile/src/features/settings/SettingsThreadRowsRouteScreen.tsx`

### `commandPalette`

A thread-first Cmd+K: threads before commands, numbered recents, attention filters, digit
quick-jump, Tab for commands, Ctrl+N/P, and each thread's last activity as an age.

- **Hooks:** `CommandPalette.tsx` calls `filterPersonalPaletteGroups`,
  `handlePersonalPaletteKeyDown`, `personalPalettePlaceholder` and `usePersonalPaletteItems`
  (every personal action), and mounts `ThreadTools`; `CommandPalette.logic.ts` adds the
  `threadAttention`, `quickJump` and `threadActivityAt` item fields, which
  `CommandPaletteThreadItems.tsx` fills; `CommandPaletteResults.tsx` renders
  `ThreadActivityHint`. `ThreadCommandSubtitle.tsx` carries a `/** @public */` tag (see below).
- **Why there:** the palette computes its groups, keys and placeholder inline in one large
  component, so a filter call on each is the smallest reach; item fields have to be set where the
  items are built.

Files: `apps/web/src/personal/commandPalette/`, `apps/web/src/components/CommandPalette.tsx`, `apps/web/src/components/CommandPalette.logic.ts`, `apps/web/src/components/CommandPaletteThreadItems.tsx`, `apps/web/src/components/CommandPaletteResults.tsx`, `apps/web/src/components/ThreadCommandSubtitle.tsx`, `apps/web/src/components/CommandPalette.browser.test.tsx`

### `messageSearch`

Threads found through their messages list newest first, by their latest matching message, in
Cmd+K and the sidebar, with the match's age on the row.

- **Hooks:** `CommandPaletteThreadItems.tsx` and `Sidebar.tsx` call
  `rankMessageMatchesNewestFirst` (`packages/shared/src/personal/messageSearchRecency.ts`, exported
  from `packages/shared/package.json`); `SidebarThreadRow.tsx` shows the match's age;
  `CommandPalette.logic.ts` and `CommandPaletteResults.tsx` carry and render it.
- **Why there:** the server has to order matches before its result limit cuts them, or the
  newest match can be cut; agents' `searchThreads` keeps relevance order.
- **Core edit:** `orchestration-v2/ThreadSearch.ts` picks each thread's newest matching message as
  its snippet and orders by it inside the query. The order can't be fixed after the query returns,
  because the limit has already dropped rows. `ThreadSearch.test.ts` pins it.

Files: `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/server/src/orchestration-v2/ThreadSearch.ts`, `apps/server/src/orchestration-v2/ThreadSearch.test.ts`, `apps/web/src/components/CommandPaletteThreadItems.tsx`, `apps/web/src/components/CommandPalette.logic.ts`, `apps/web/src/components/CommandPaletteResults.tsx`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`

### `settleWhenDone`

Arm a thread to settle itself when its current run finishes with nothing pending, with or without
a window open.

- **Hooks:** server: `apps/server/src/personal/settleWhenDone.ts` adds one Layer in `server.ts`'s
  routes, keeps armed threads in `<stateDir>/personal/settle-when-done.json`, serves
  `/api/personal/settle-when-done`, and sends `thread.settle`; `http.ts` exports
  `authenticateRawRouteWithScope` for every fork route. Web: `PersonalHost` mounts
  `SettleWhenDoneSync`; `Sidebar.tsx` adds the menu item with
  `.flatMap(withSettleWhenDoneMenuItem(threadRef))` and claims it with
  `handleSettleWhenDoneChoice`; the palette item comes through `usePersonalPaletteItems`
  (`CommandPalette.tsx`); `SidebarThreadRow.tsx` shows the mark through `QuietRowTrailing`.
- **Why there:** the server owns settling so it works with no window; the auth export reuses
  upstream's cookie, bearer and DPoP checks instead of copying them.

Files: `apps/server/src/personal/settleWhenDone.ts`, `apps/web/src/personal/settleWhenDone/`, `apps/server/src/server.ts`, `apps/server/src/http.ts`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/CommandPalette.tsx`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`

### `watch`

Watch a thread: a ring on its row and a big green dot when it finishes; the watch clears when the
thread is settled, archived or deleted.

Watch pressure escalates a watched thread that finished and hasn't been opened, counting only
focused, visible time from the finish (`watch/pressureMachine.ts`, unit-tested): the big dot to
2 min; a row wash that rises continuously to 5; a slow breath from 5 (a static strong wash under
`prefers-reduced-motion`); at 8 a lock that dims and blurs the app and takes its clicks and keys,
leaving the watched rows open and a card that lists every finished watched thread, oldest first,
each with Back to it. Snooze 5 min (or hold Esc for 1 s) holds the lock for 5 min of active time;
Stop watching ends it. Opening the thread by any route clears it, the thread on screen never
escalates, and the lock waits while a dialog is open, the open thread asks a question (decision
cards included) or William is already in a watched thread. `WatchSync` renders `WatchPressure`,
which ticks once a second and draws the lock; `QuietRowTrailing` renders `WatchPressureWash`.
Settings › Personal › Watch holds the switch (on by default) and the stage times (2/5/8 min),
kept per window in `watch/pressureSettings.ts`; the palette's "Toggle watch pressure" flips the
switch. The lock's card sits mid-window, below the title bar's drag band, which swallows clicks in
Electron.

- **Hooks:** server: `apps/server/src/personal/watch.ts` adds one Layer in `server.ts`, keeps
  `<stateDir>/personal/watched-threads.json`, serves `/api/personal/watch`, and subscribes to
  `streamDomainEvents` to drop a watch on `thread.settled`, `thread.archived` or `thread.deleted`.
  Web: `PersonalHost` mounts `WatchSync`; `Sidebar.tsx` adds `.flatMap(withWatchMenuItem(threadRef))`
  and `handleWatchChoice`; `QuietRowTrailing` draws the ring, dot and pressure wash;
  `ThreadStatusIndicators.tsx` renders the palette's done dot as `PaletteDoneDot`.
- **Why there:** an event subscription clears watches without touching the code that settles,
  archives or deletes.

Files: `apps/server/src/personal/watch.ts`, `apps/web/src/personal/watch/`, `apps/server/src/server.ts`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/ThreadStatusIndicators.tsx`

### `agentsShelf`

Standing agents leave the thread list for a one-line-per-agent shelf above Pinned. An agent thread
opens like any other thread, with its work-items strip expanded. The inner circle (role `inner`) lists
under "Agents"; area-of-focus agents (role `area`) list under "Area agents", which starts
collapsed. Each section remembers its own collapsed state, hides when empty, and while collapsed
its header shows its agents' most urgent status: a pending input, then a finished run to review,
then the working dot (`sectionAttention` in `agentShelf.logic.ts`).

- **Hooks:** server: `apps/server/src/personal/agentRoles.ts` adds one Layer in `server.ts`, keeps
  `<stateDir>/personal/agent-roles.json` (`{ roles: { <threadId>: "inner" | "area" } }`), serves
  `/api/personal/agent-roles` (GET the roles, POST `{ threadId, role | null }`), and drops a role
  on `thread.deleted`. Web: `PersonalHost` mounts `AgentRolesSync`; `Sidebar.tsx` filters agent
  threads out with `Agents.useWithoutAgentThreads(listedThreads)`, mounts `Agents.AgentsShelf`
  above the list, finds a shelf row's thread in the unfiltered list for its context menu, and adds
  `.flatMap(Agents.withAgentRoleMenuItem(threadRef))` ("Make agent ▸ Inner circle / Area of focus /
  Not an agent") with `Agents.handleAgentRoleChoice`; the palette items come through
  `usePersonalPaletteItems`. Each row polls the work-items route with `nextWake=1` every 30 s:
  the items go into the strip's store, the wakes into `agentWakesStore.ts`.
  `WorkItemsStrip` starts expanded for agents. The timeline is upstream's, untouched.
- **Why there:** the partition, menu and timeline are built inline in those files, and filtering
  the partition's input moves agent threads out of every section without touching the sections.
- **The row** is quiet: the name, the sidebar's input or working dot when one applies (an open
  decision card is a pending input request, so it shows the input icon), and a dim note only when
  it carries news. An agent that wakes within 2 hours or ran within the last hour shows no note. One
  asleep longer shows a moon and when it wakes, shortest ("3pm", "Mon", "Dec 21"). A reported wake
  more than 30 minutes past with no run since shows a muted alarm and its time in the warning
  color: the one case worth William's eye. Hovering shows the detail: the next wake and its
  source, a missed wake, and the last run (the latest run's start). No source knowing a wake shows
  nothing rather than a guess. "Agent wake times" on Settings › Personal, or the palette's "Toggle agent wake times"
  (`showAgentWakeTimes`, per browser, off by default), is the experimental always-show variant:
  the next wake with an alarm, else "ran 12m ago".
- **The next wake** (`apps/server/src/personal/workItems/nextWake.ts`) is the earliest still to
  come of the thread's open items' `wakeAt`, upstream's enabled scheduled tasks bound to the thread
  (`threadId` set, read through `ScheduledTaskService.list` in `http.ts`), and the wakes outside
  schedulers report with `bin/t3-items next-wake` (Work items below). The route also returns the
  latest reported wake that has passed, unless over 24 hours ago, for the missed-wake mark.

Files: `apps/server/src/personal/agentRoles.ts`, `apps/web/src/personal/agents/`, `packages/shared/src/personal/`, `apps/server/src/server.ts`, `apps/web/src/components/Sidebar.tsx`

### `mobileAgents`

The phone's thread list splits like the desktop sidebar: the agent threads leave the list for two
sections above it, Agents (inner circle) and Area agents (collapsed by default), each under the
desktop's rule header (`SectionHeader`: label, hairline, the collapsed section's loudest mark,
chevron). Rows show the name, the thread rows' quiet status (`ShellQuietStatus` in
`personal/rowParts/shellStatus.tsx`, the row rules applied to a shell: on a call, needs you,
working, done and unread, nothing when seen), and a dim wake time only when it sleeps more than 2
hours, or a flagged time when it missed a wake. No counts. The shelf reads every thread shell, not
the list's: an agent launched by another agent sits under its parent and is missing from the
navigation shells. While a search runs, agents stay in the list so search finds them.

- **Hooks:** `features/home/HomeScreen.tsx` passes its threads through `useAgentSplit` before
  `useThreadListV2`, and renders `<AgentsSection>` at the end of the list header.
- **Why there:** HomeScreen builds the list's input and header inline, and filtering the input
  moves agents out of every shelf without touching the shelves, as on desktop.
- **Data:** the server's `/api/personal/agent-roles` route is the only list of agents, read over
  the phone's own connection (`apps/mobile/src/personal/environmentRoute.ts`, the twin of
  `apps/web/src/personal/environmentRequest.ts`) every minute and on foreground; each agent's wakes
  come from the work-items route with `nextWake=1`. Ordering and the row note are shared with the
  web shelf in `packages/shared/src/personal/agentRows.ts`, which the web's `agentShelf.logic.ts`
  re-exports. A stock server answers 404, and the section stays empty. The phone's Hermes has no
  `Array.prototype.toSorted`, so shared code copies with spread and sorts.

Files: `apps/mobile/src/personal/agents/`, `apps/mobile/src/personal/environmentRoute.ts`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/mobile/src/features/home/HomeScreen.tsx`

### `mobileModelPicker`

The phone's model sheet opens on one short list: the server's pinned models (Favorites), then the
models of the threads William used most recently, at most six, each with its provider's icon and
instance badge. The thread's current model always shows. A tap applies the model and closes the
sheet. Effort (as a grid of choices) and boolean options such as Fast Mode sit in a card below.
"All models" pushes upstream's full catalog, which keeps search, pinning, hidden models and
runtime.

- **Hooks:** `features/threads/ThreadSettingsSheet.tsx` adds the `PersonalQuickModels` route to
  its picker stack with `quickModelsScreen(...)` and opens on it while `QUICK_MODEL_PICKER`
  (`apps/mobile/src/personal/modelPicker/index.tsx`, always `true`) is set.
- **Why there:** the picker stack and its session (staging, favorites, option changes) are private
  to that file. The fork passes the session's context object to its screen, so it reuses
  upstream's model application instead of copying it and doesn't import the sheet back.
- **Recent models** come from the threads' own `modelSelection`, newest message first, so there is
  no list of its own to keep (`quickModels.ts`, unit-tested).

Files: `apps/mobile/src/personal/modelPicker/`, `apps/mobile/src/features/threads/ThreadSettingsSheet.tsx`

### `mobileDecisionCard`

The phone matches desktop when an agent puts a work-item decision card on a thread: the card sits
above the composer (question, options, a one-line answer, dismiss) and the composer stays free, so
William can send ordinary messages and leave the decision open. The card answers and dismisses
through the thread's own runtime-request commands; a tapped option adds its index (`choice`,
`decisionAnswers`), so the server reads its intent, and typed words add none. A message sent meanwhile neither answers nor
dismisses it, since a decision card is a message-mode question that doesn't block the thread.
An agent's own ask-user question still takes the composer over for its answer, on the phone and on
desktop, and approvals still gate the turn.

- **Hooks:** `state/use-selected-thread-requests.ts` passes the thread's pending questions through
  `withoutDecisionCards` before it picks the one that owns the composer, as the web's
  `usePendingThreadRequests.ts` does; `features/threads/ThreadDetailScreen.tsx` renders
  `<ThreadWorkPanel />` (`mobileWorkPage`: the work-items strip, then `<DecisionCard />`) beside
  the child-approval cards.
- **Why there:** the phone picks the composer-owning question in that hook and nowhere else, and
  the panels above the composer are inline JSX in the screen.
- **Shared rule:** `packages/shared/src/personal/decisionCards.ts` (`isDecisionCard`,
  `withoutDecisionCards`), which the web's `personal/workItems/decisionCards.ts` re-exports. The
  phone card shows the question text whole; the desktop's attachment preview is not on the phone.

Files: `apps/mobile/src/personal/decisionCard/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/mobile/src/state/use-selected-thread-requests.ts`, `apps/mobile/src/features/threads/ThreadDetailScreen.tsx`

### `questionDrafts`

An answer typed on an agent's open question survives a reload, an app restart and a failed send,
on desktop and on the phone, and clears only once the server takes the answer. Each client still
keeps its drafts in its own in-memory map, keyed by request; `keepQuestionDrafts` mirrors that
map into storage (localStorage on the web, a file in the phone's documents) and reads it back on
start. The clients' own pruning still decides when a draft goes, so a sent or resolved request
drops out of storage too. On the phone the custom answer is multiline and grows to 160 points,
then scrolls inside, and Submit names what it waits on ("Answer question 2 to submit") instead
of only greying out.

- **Hooks:** `PersonalHost.tsx` imports `personal/questionDrafts/keepQuestionDrafts.ts`, which
  keeps the web's `usePendingUserInputAnswers` and `usePendingUserInputQuestionIndex` stores;
  `state/use-selected-thread-requests.ts` calls `keepQuestionDraftsAtom` on the phone's draft
  atom; `PendingUserInputCard.tsx` takes Submit's label from `submitLabel`;
  `QuestionAttachments.tsx` spreads `useGrowingAnswerField()` on the custom-answer field.
- **Why there:** both clients hold drafts only in those stores, and the phone's label and field
  are inline JSX with no slot.
- **Shared rule:** `packages/shared/src/personal/questionDrafts.ts`.

Files: `packages/shared/src/personal/questionDrafts.ts`, `packages/shared/package.json`, `apps/web/src/personal/questionDrafts/`, `apps/web/src/personal/PersonalHost.tsx`, `apps/mobile/src/personal/questionCard/`, `apps/mobile/src/state/use-selected-thread-requests.ts`, `apps/mobile/src/features/threads/PendingUserInputCard.tsx`, `apps/mobile/src/features/threads/QuestionAttachments.tsx`

### `mobileWorkPage`

The phone gets the desktop Work page as a navigation tab, Work, beside Threads, Pulls, Issues and
Usage. It is listed in Settings → Navigation tabs and is shown and hidden there like upstream's
tabs. The iPhone's floating dock is native (`T3SidebarTabBarView.swift`); its label and symbol maps carry
`work`, so Work is a dock tab like the others. The tab searches every server's work items by ref, title and note, filters Open, Waiting on
you and Closed, and lists waiting on William first, then the most recently updated. A row shows
its ref, title, status, owner thread and age, and a waiting row shows its card's question. A tap
opens the row in place: the card, answered right there through the owner thread's
runtime-request commands, as the desktop Work page answers it; then the note, the requester and
Open thread. The thread screen also gets the desktop strip above the composer: "N open" and the
first item's title, which expand to rows ("W1 · worker on it · Check the export"), and a row
expands to its note. The thread's decision card follows the strip.

- **Hooks:** `navigation-tab-order.ts` spreads `PERSONAL_TABS` and `PERSONAL_TAB_LABELS`
  (`apps/mobile/src/personal/work/tab.ts`) into upstream's tab list and labels, and
  `navigation-tabs.ts` spreads in the icon. `WorkspaceExtraTab.tsx` renders `<WorkTab />` beside
  Usage and Workflows. Every per-tab record (`workspace-tabs-state.ts`,
  `WorkspaceTabsContext.tsx`, `WorkspaceToolbar.tsx`) takes a `work` entry, and the single-page
  checks (`workspaceUsesColumns`, and Android's two pane switches) name it.
  `SettingsNavigationRouteScreen.tsx` imports the optional-entries list from `tab.ts`, which adds
  Work to upstream's. `ThreadDetailScreen.tsx` mounts `<ThreadWorkPanel />` (the strip, then
  `<DecisionCard />`) where the decision card mounted.
- **Why there:** upstream's mobile tabs are a closed `as const` list with records keyed by tab and
  no registry, so a new tab costs one entry in each, as Usage does.
- **Data:** no new server routes. The tab reads `/api/personal/work-items/all?closed=1` from every
  connected server (`workIndexStore.ts`), every 15 s while it shows and on foreground. The strip
  reads `/api/personal/work-items?threadId=` every 8 s while the thread shows. Both go over the
  phone's own connection (`environmentRoute.ts`). A card is the owner thread's pending request
  (`pendingRequestsAtom`), answered by the same `DecisionCardBody` as above the composer, with
  `inline` set. The search and order rules are `packages/shared/src/personal/workSearch.ts`
  (also the `WorkItem` types), which the web's `workSearch.ts` and `workItemsClient.ts`
  re-export.
- **Tests:** `apps/mobile/src/personal/work/work.logic.test.ts` covers the tab's registration,
  hiding and showing it, search, filters and the strip's order; `workSearch.test.ts` in shared
  covers matching and order.

Files: `apps/mobile/src/personal/work/`, `apps/mobile/src/personal/decisionCard/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/mobile/src/features/layout/workspace/navigation-tab-order.ts`, `apps/mobile/src/features/layout/workspace/navigation-tabs.ts`, `apps/mobile/src/features/layout/workspace/WorkspaceExtraTab.tsx`, `apps/mobile/src/features/layout/workspace/workspace-tabs-state.ts`, `apps/mobile/src/features/layout/workspace/WorkspaceTabsContext.tsx`, `apps/mobile/src/features/layout/workspace/WorkspaceToolbar.tsx`, `apps/mobile/src/features/layout/workspace/WorkspaceRootScreen.android.tsx`, `apps/mobile/src/features/layout/workspace/AndroidWorkspaceSidebar.android.tsx`, `apps/mobile/src/features/settings/SettingsNavigationRouteScreen.tsx`, `apps/mobile/src/features/threads/ThreadDetailScreen.tsx`, `apps/mobile/modules/t3-native-controls/ios/T3SidebarTabBarView.swift`

### `mobilePersonalSettings`

Settings › Personal on the phone: the desktop page at phone width, reading and writing the fork
server's copies, so a change on either shows on both. A row at the top of the Settings list opens
it, beside Work's row. Voice calls come first: the engine (Codex subscription and OpenAI key marked
Cloud, On the Mac marked Local, and the section title says which is on), then upstream's Read aloud
section, then the pause before sending and its Dynamic switch. Then Memory recall (the switch; the lifts show and are set
on the desktop) and Default tools (a switch per server; off keeps it on for the open threads using
it, as the desktop offers). The desktop's per-window settings (vim, dictation, wake times, watch
pressure) have no phone counterpart and stay off the page.

- **Shared voice settings:** the engine, the pause and Dynamic live on the fork server at
  `/api/personal/voice/settings` (`apps/server/src/personal/voice/voiceSettings.ts`, in the voice
  layer, `<stateDir>/personal/voice-settings.json`; shape in
  `packages/shared/src/personal/voiceSettings.ts`). The desktop's `VoiceSettingsSync` (mounted by
  `PersonalHost`) and the phone's `voiceSettingsSync.ts` pull them on start and on return to the
  front and send each local change. A server without the route
  leaves each device's own saved choice in charge, and the phone says so under the section.
- **Hooks:** `Stack.tsx` registers the `SettingsPersonal` screen and spreads its title;
  `SettingsRouteScreen.tsx` adds `usePersonalSettingsRow()` to the top rows.
- **Why there:** Settings pages are static screens in the navigator config with no registry, and
  the list's top rows are built inline, so a page costs one screen entry and one row.

Files: `apps/mobile/src/personal/settings/`, `apps/mobile/src/personal/voiceCall/`, `apps/server/src/personal/voice/`, `apps/web/src/personal/voice/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/mobile/src/Stack.tsx`, `apps/mobile/src/features/settings/SettingsRouteScreen.tsx`

### `mobileThreadHeader`

The phone's thread page has an opaque bar with a hairline divider. Upstream's glass bar let
messages show blurred through it and softened the text just below it with UIKit's scroll-edge
effect, which read as a faint second line under the title. The bar now fills with the sheet color
and draws its shadow line in the header foreground at 22% opacity (the theme's header border
nearly vanishes on dark themes), and the thread's scroll view turns its edge effects off, so text stays sharp up
to the divider. The bar stays transparent to layout, so the feed's insets, scroll anchoring and
the composer are unchanged. Other pages keep the glass bar.

- **Hooks:** `Stack.tsx` wraps the `Thread` route's options in `opaqueThreadHeader()`;
  `V5StackHeader.ios.tsx` passes the bar appearance through `opaqueBarAppearance()`, which
  changes only a route that asked for the opaque bar.
- **Why there:** route options are set in the navigator config, and the bar's UIKit appearance is
  built only in the header renderer.
- **Limits:** JavaScript only; it ships in an OTA update, with no native build.

Files: `apps/mobile/src/personal/threadHeader/`, `apps/mobile/src/Stack.tsx`, `apps/mobile/src/native/V5StackHeader.ios.tsx`

### `mobileVoiceCall`

Voice calls from the phone, the same call as the desktop's `voiceCall`: the phone button in a
thread's composer calls that thread, hands-free. The engines, their order (Codex subscription,
then local, then the OpenAI key), the server routes, the spoken summaries, "stop", approvals by
voice and the idle timeout are the desktop's; the server is unchanged.

- **Design: where each engine runs.** The server stays the broker for every engine; the phone
  replaces only the renderer's audio.
  - **Codex subscription and OpenAI key:** the phone holds the WebRTC link itself
    (`react-native-webrtc`). Its SDP offer goes to `/api/personal/voice/call` over the phone's
    usual connection (the LAN, or away from home the T3 Connect Cloudflare tunnel); the server
    passes it to `codex app-server` (or GPT-Live) and returns only the answer. Audio then flows
    phone ↔ OpenAI directly, never through the Mac or the tunnel, so it sounds the same at home
    and away. Relaying audio through the server would need a WebRTC stack in Node and would add
    the tunnel's round trip to every audio frame, for nothing.
  - **Local (Parakeet and Kokoro on the Mac):** the desktop's loop, over HTTP. The phone captures
    16 kHz PCM natively, finds utterances with the shared detector, posts each to `/local/hear`
    (Parakeet on the Mac), polls `/local/speech` every 400 ms and plays `/local/audio`'s MP3
    (Kokoro). Through the tunnel each request adds roughly 50–150 ms and an utterance upload
    (about 85 KB a second of speech) takes a moment on a weak uplink, so a reply comes about a
    second later than at home; fine for talking to an agent, and it costs $0.
  - **Shared code:** the call's state, the controller (start, mute, refresh, hang up, errors), the
    data-channel event names, the utterance detector and the local engine's loop live in
    `packages/shared/src/personal/voiceCall/`; the desktop store and the phone store are each a
    platform adapter over it.
- **Design: CallKit is the call.** Every call is a CallKit VoIP call
  (`apps/mobile/modules/t3-personal-call`), so it behaves like a phone call: the lock screen,
  the Dynamic Island, CarPlay's call screen and car Bluetooth, the steering-wheel hang-up and
  mute, and background running while the screen is locked (an active CallKit audio session keeps
  the app and its JavaScript running; `UIBackgroundModes` already has `audio`). CallKit owns the
  audio session (`playAndRecord`, `voiceChat`, Bluetooth HFP, speaker when no headset or car is
  connected) and hands it to WebRTC in manual-audio mode, or, for the local engine, to an
  `AVAudioEngine` with Apple's echo cancellation that captures the mic and plays Kokoro. A
  CallKit hang-up or mute (car, lock screen) reaches the call through `onEnded` and `onMuted`; an
  incoming phone call that is answered ends the voice call. CallKit needs the `voip` background
  mode (fork builds add it, see `phoneBuild`); without it every CallKit request fails as
  unentitled, which is why build 3's lock screen showed only the mic dot. Where CallKit refuses,
  the module runs the session itself, the call goes on without the system UI, and the transcript
  sheet says why. `PersonalCallKit.swift` owns the provider and knows calls, not audio: the
  outgoing call passes it handlers for configuring and activating audio, system ends and mute.
  Incoming calls (agents ringing William) add `reportIncoming` and an answer action to it; see
  `phoneIncomingCalls`.
  CallKit needs no CarPlay entitlement and routes the call's audio to the car; whether the car's
  screen shows the call is unconfirmed until a drive test (a developer reports an outgoing CallKit
  call on iOS 27.2 beta did not). A CarPlay app of its own needs an Apple CarPlay entitlement
  (communication, or the newer voice-based conversational category); the voice receipt
  (`outputs/t3-personal-phone-voice/`) has the recommendation.
- **The bar:** the phone button sits beside the mic; long-press picks the engine (kept on the
  phone). On a call the bar above the composer shows who has the floor (the desktop's
  fixed-size dot, its label spoken by VoiceOver), the time, where the audio goes as a symbol
  (CarPlay, Bluetooth, Speaker, Phone), mute and hang up, at one width; the dot opens the
  transcript and the Label my turns switch. A voice problem has its own line above the bar.
- **No dictation button:** William dictates with Wispr Flow or calls, so `SHOW_DICTATION = false`
  in `VoiceCall.tsx` hides the composer's microphone; the call button stays.
- **Hooks:** `ThreadComposer.tsx` imports and renders `VoiceCallButton` beside the dictation
  button and `VoiceCallBar` above the composer, and gates the dictation button on `SHOW_DICTATION`; `apps/mobile/package.json` adds
  `react-native-webrtc` (and `pnpm-lock.yaml` with it); `packages/shared/package.json` exports
  the shared module. The native module lives in `apps/mobile/modules/t3-personal-call/`, which
  the budget lists as fork-only (Expo autolinks only `modules/<name>`).
- **Why there:** the composer row is built inline, so an element there is the smallest reach; the
  native module has to sit where Expo autolinks it.
- **Tests:** `packages/shared/src/personal/voiceCall/voiceCall.test.ts` (the controller's start,
  hang-up, idle-timeout end, failed link, refused microphone and server, mute; the local loop's
  barge-in) and `utteranceDetector.test.ts`; the desktop's `VoiceCall.browser.test.tsx` runs the
  same controller through the browser adapter.

Files: `apps/mobile/src/personal/voiceCall/`, `apps/mobile/modules/t3-personal-call/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/mobile/src/features/threads/ThreadComposer.tsx`, `apps/mobile/package.json`, `pnpm-lock.yaml`

### `phoneBuild`

The fork's phone app build: signed over-the-air JavaScript updates from William's own Mac, cached
native builds for TestFlight, and the Expo config fork builds need.

- **Over-the-air updates, self-hosted.** Fork builds take expo-updates from the fork server's
  `/api/personal/updates/manifest` (Expo Updates protocol v1), not EAS. The phone reaches it
  through the T3 Connect tunnel's public hostname, at home and away. The route needs no sign-in:
  expo-updates sends no T3 credentials, the bundle is this public repo's code, and every manifest
  is signed (RSA-SHA256, key id `main`) with a key the server never holds; the app ships its
  certificate (`apps/mobile/src/personal/updates/code-signing-certificate.crt`) and runs only
  what that key signed. The private key and the App Store Connect settings live on the Mac, in
  `~/.appstoreconnect/` (`t3personal-phone.json` names them), never in git.
- **Runtime version is the native fingerprint**, so an update lands only on binaries built from the
  same native code. `build-testflight` records each build's runtime in the store's `builds.json`,
  and `publish-update` refuses an update whose fingerprint no build has.
- **Publishing:** `scripts/personal/phone/publish-update --message "…"` bundles the checkout's
  JavaScript (`expo export`), signs it, writes it to `<stateDir>/personal/phone-updates/ios/` and
  checks the result as the phone would; `--rollback` sends phones back to their build's own
  JavaScript; `--check <manifest URL>` fetches over HTTP and verifies a served update. The phone
  checks on launch and after 15 minutes in the background, downloads, and runs the update on the
  next launch (or offers "Install Now" after 30 minutes in the app): upstream's
  `features/updates/app-updates.ts`, unchanged. Settings › About shows the build, the
  JavaScript's label (`PHONE_JS_LABEL`) and the update it runs.
- **Native builds:** `scripts/personal/phone/build-testflight --build <n>` builds a commit in one
  long-lived checkout (`~/Code/t3code-personal-wt/testflight-build`), so `ios/`, Pods and
  DerivedData stay warm. It regenerates the native project only when the fingerprint changed,
  compiles C++ through ccache, archives under `nice -n 10`, waits for any other heavy build,
  checks the binary embeds the runtime it resolved, exports, uploads with the App Store Connect
  key, and logs each phase's time to `build-times.jsonl` in the store.
- **Config:** `withPersonalPhone` (`apps/mobile/src/personal/phoneBuild/phoneConfig.ts`) adds, for
  `T3CODE_IOS_PERSONAL_TEAM=1` builds only, the update URL and code signing, CallKit's `voip`
  background mode, and the "T3 Personal" home-screen name.
- **Hooks:** `app.config.ts` exports `withPersonalPhone(config)` (an import and one changed line);
  `server.ts` adds the route's Layer (two lines).
- **Why there:** the Expo config is one inline object, and its export is the only place to change
  it; the server composes its routes in `server.ts`.
- **Tests:** `apps/server/src/personal/phoneUpdates/format.test.ts` (signing, 204 when current,
  signed multipart, rollback directive, asset paths), `phoneConfig.test.ts`.

Files: `apps/mobile/src/personal/phoneBuild/`, `apps/mobile/src/personal/updates/`, `apps/mobile/src/personal/brand/`, `apps/server/src/personal/phoneUpdates/`, `scripts/personal/phone/`, `apps/mobile/app.config.ts`, `apps/server/src/server.ts`

### `phoneSignIn`

Fork phone builds sign in to T3 Connect with an email code only. Clerk's native `AuthView`
offers what T3's Clerk instance has turned on, and two of those fail for this bundle id: Google
redirects to `clerk://<bundle id>.hosted-callback`, which T3's instance doesn't allow, and
passkeys are bound to T3's own app.

- **Hooks:** `AccountView.tsx` renders `EmailCodeSignIn` instead of `AuthView` when the build is
  a fork build (`extra.iosPersonalTeamBuild`), three lines.
- **Why there:** `AuthView` takes no option to hide providers, and ClerkKit's environment is
  read-only, so the fork swaps the form rather than patching the native SDK.
- **The form:** email, then the code, through Clerk's `useSignIn` (`signIn.create`,
  `emailCode.sendCode`, `emailCode.verifyCode`, `finalize`); the session lands in the same
  Clerk client the rest of the app reads.
- **Tests:** `emailCodeSignIn.logic.test.ts`.

Files: `apps/mobile/src/personal/signIn/`, `apps/mobile/src/features/cloud/AccountView.tsx`

### `phoneThreadBar`

The phone thread view's top-right bar shows the thread's running subagents instead of upstream's
files, terminal and git pill, which William never uses on the phone.

- **The button:** a numbered circle counting the thread's subagents (through `lineage`) and the
  tasks it delegated (through `delegatedFrom`, any environment), at any depth, that are at work by
  the desktop sidebar's test (an active runtime not blocked on a thread wait), need William, or
  finished unseen, by the thread rows' rules (`shellRowContent`). Its menu lists them, needs-you
  first: the needs-you symbol, a filled circle for working, an open one for done (a system menu
  draws one color, so the subtitle says it too), then provider, model and running time; a row
  opens that child thread. With none, the bar shows nothing but upstream's More menu, if any.
- **Hook:** `ThreadHeader.tsx` passes the thread and its activity menu to `usePersonalThreadBar`
  and renders its actions and menus (four lines). `PERSONAL_THREAD_BAR = false` restores the pill.
- **Tests:** `apps/mobile/src/personal/threadBar/runningChildren.test.ts`.

Files: `apps/mobile/src/personal/threadBar/`, `apps/mobile/src/features/threads/ThreadHeader.tsx`

### `phoneCallPill`

Away from a live call's thread, the phone shows where the call is: a green pill in the top bar
with the thread's name and the call time ("David · 3:12", the desktop's "← David · 3:12"), which
opens the call's thread, and a phone mark in that thread's quiet status (thread rows, the Agents
shelf). `voiceCallStore` writes the call into `activeCall.ts`, which holds no native code, so the
thread list reads it without loading the call's audio stack. CallKit already names the call by
the thread's title when it starts (`begin(title)`); renaming it mid-call needs a native
`reportCall(with:updated:)` method.

- **Hooks:** `WorkspaceToolbar.tsx` adds the pill as the home lists' innermost trailing toolbar
  item, so it sits between the title and the search and compose buttons; `ThreadHeader.tsx` passes
  `usePersonalThreadBar`'s `trailing` (the pill on any thread but the call's) to `AppBar`.
- **Why there:** both bars build their native toolbar items inline, and the toolbar reads only
  direct `Toolbar.Custom` children, so a mount point elsewhere can't place an item in it.
- **Tests:** `apps/mobile/src/personal/voiceCall/activeCall.test.ts`.

Files: `apps/mobile/src/personal/voiceCall/`, `apps/mobile/src/features/layout/workspace/WorkspaceToolbar.tsx`, `apps/mobile/src/features/threads/ThreadHeader.tsx`

### `phoneIncomingCalls`

Agents ring William's iPhone like a phone call. The `t3_call_william` MCP tool takes a reason and
the decision needed (and optionally the thread the call opens in, default the caller's). The
phone rings on the lock screen as an incoming call from the agent; answering opens a voice call in
that thread whose first words, as soon as the phone's audio is up and without waiting for a hello,
are "William, this is <caller>. <Reason>. <Decision>", with no pleasantries (the lock screen
already shows the call is from T3). A decline, or 40 s with no answer, wakes the agent that rang with a system note
to leave the decision as a `t3_request_decision` card instead. When an agent may ring is the
agent's own rule (David's interruption ladder), not this tool's.

- **Push:** upstream's relay pushes only to T3's own bundle id, so the fork server sends VoIP
  pushes to Apple itself (`apps/server/src/personal/phoneCalls/apns.ts`: HTTP/2, an ES256 token
  from an APNs auth key of the app's team, topic `<bundle id>.voip`, expiration 0 so a late push
  never rings). `<state dir>/personal/phone-calls/apns.json` names the team and a key per APNs
  environment (`{"teamId", "production": {"keyId", "keyPath"}, "sandbox": {…}}`), since Apple's
  keys can be limited to one; TestFlight builds use production, development builds sandbox. The
  key never leaves its file, and `apns.json` is read per ring, so a new key needs no restart.
  Without one the tool says what is missing.
- **Phone:** `PersonalVoip.swift` starts PushKit at launch (an Expo app-delegate subscriber), so
  a push that wakes a killed app is reported to CallKit before any JS runs, as iOS requires for
  every VoIP push. `PersonalCallKit` shows the ring, answers it (configuring the call's audio),
  and ends it as declined or, after 40 s, missed. JS (`apps/mobile/src/personal/incomingCall/`)
  registers the VoIP token with every connected server (`/api/personal/phone/device`, with the
  environment id the phone knows that server by, which the push carries back), opens the ring's
  thread and starts the voice call with the ring's id, which adopts the answered CallKit call
  instead of starting an outgoing one, and reports declines and misses
  (`/api/personal/phone/ring`).
- **Answered on the lock screen:** the app stays in the background, so nothing a return to the
  foreground does happens. `answer.ts` tells the server it picked up (`answering`), asks the
  connection to re-check its socket (a suspended one dies without a close), and gives the start
  45 s; then it hangs up, ends the CallKit call and reports `missed`, never a silent connected
  call. Natively, the answer holds a background task until the call is live, and a 50 s watchdog
  ends it if JavaScript never got that far. `lockedKeychain.ts` re-saves the keychain items a
  call needs (the saved environments, the DPoP key, the T3 Connect token cache) as readable after
  first unlock, whenever the app is unlocked and active: expo-secure-store's default can't be read
  with the phone locked. Clerk's own cache already uses that setting.
- **Server:** `PhoneCalls` keeps the registered phones (`phone-calls/devices.json`, owner-only)
  and the rings. A voice call started with `ringId` takes the ring's opening line once
  (`VoiceCall.ts` passes it to the broker, which says it before anything else). Words the Codex
  voice gets before the client's WebRTC link is up go unsaid, so on a peer call a client
  that starts with `reportsReady` has its first words (and anything said meanwhile) held until it
  posts `/api/personal/voice/ready` once its peer connects (`PeerLink.connected`; 10 s at most),
  then said 300 ms later; the server says them at 15 s regardless. A local call's client fetches
  its speech itself, so it needs no hold. A ring still
  unanswered after 60 s counts as missed, so a phone that never reports still wakes the agent.
  An `answering` report holds that for 90 s from the pick-up, and a pick-up that still fails wakes
  the agent with "William picked up, but the call couldn't start". An answered ring never wakes it.
- **Providers:** the tool is in the fork's own toolkit, so every provider that gets fork tools
  has it; Qwen's slim set doesn't, and its agents can't ring.
- **Hooks:** `McpHttpServer.ts` registers the toolkit beside the other fork toolkits (two lines);
  `App.tsx` installs the phone side with the app's other services (two lines). The routes mount
  inside the voice call's layer, so `server.ts` is unchanged.
- **Tests:** `apps/server/src/personal/phoneCalls/phoneCalls.test.ts` (the token store, the ring's
  states and opening line, the APNs token and request, the ring path end to end with a fake APNs),
  `apps/server/src/personal/voice/broker.test.ts` and `packages/shared/src/personal/voiceCall/`
  (the opening held until the link is up, its fallback, and older clients said to at once)
  and `apps/mobile/src/personal/incomingCall/` (`ring`, `answer`: the deadline and every way a
  start can fail; `lockedKeychain`: the re-save, and that upstream still uses each key).

Files: `apps/server/src/personal/phoneCalls/`, `apps/mobile/src/personal/incomingCall/`, `apps/mobile/modules/t3-personal-call/`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/mobile/src/App.tsx`

### `agentSoul`

Each standing agent can run on a `SOUL.md` in the vault (`agents/<slug>/SOUL.md`): its name, job,
boundaries and pointers to runbooks. T3 hands it to the model with its own runtime instructions,
so a compaction can't erode it, on every provider.

- **Hooks:** server: the agent-roles layer (`agentRoles.ts`) keeps an optional `soul` map
  (`{ soul: { <threadId>: "<slug>" } }`, POST `{ threadId, soul | null }`, agents only), starts
  `personal/agentSoul/AgentSoul.ts` and merges its route, GET `/api/personal/agent-soul?threadId=`
  (owner scope): path, status, applied or pending, size against the cap, and the last 8 commits
  with diffs. `ProviderSessionManager` maps each opened session runtime through `AgentSoul.withSoulTurns` (a proxy), which
  passes every turn, resume and compaction input through `withThreadInstructions`: it sets
  `threadInstructions` and never fails. Web: the
  agent's menu (shelf row or sidebar) gains "Instructions…" through `withAgentRoleMenuItem`, the
  palette gains "Agent instructions (SOUL.md)", `PersonalHost` mounts `SoulDialogHost`, and a shelf
  row shows a warning icon when the file can't be served. The roles GET also lists
  `unmappedSouls`, committed souls no thread is mapped to; the shelf shows a line for each, with
  Attach when the slug names exactly one agent without a soul.
- **Roles file:** an `agent-roles.json` that won't parse is renamed to
  `agent-roles.json.corrupt-<timestamp>` before the store starts empty, so the next save can't
  wipe every role and soul; the vault's `t3_personal_server.py` backs up `personal/*.json`.
- **Rules:** the server serves the committed version (`git show HEAD:`), never the working file,
  so a half-written edit never reaches a model; the dialog shows uncommitted edits as such. Over
  10,000 characters, a symlink (committed or on disk), a path that leaves the vault, an invalid
  slug or any read failure serves a one-line notice naming the file and the problem instead, and
  never fails the turn. Each thread pins the version it loaded until its context ends (a
  compaction, a fresh-context run or a new native session), so a commit doesn't bust the prompt
  cache mid-context; pins live in `<stateDir>/personal/agent-soul-pins.json`. The vault is
  `T3_PERSONAL_VAULT_DIR`, else `~/Documents/My vault`.
- **Per provider:** Claude appends it to the system prompt when its process opens, and a new pin
  reopens the process (resuming the same session), unless background work is running in it. Codex sends it as
  `additionalContext` application entries, split under 3,600 bytes each
  (`personal/agentSoul/codexContext.ts`). Grok Build (cursor) and Gemini (ACP) append it to the
  runtime text they re-send after a compaction or a change; cursor reports no compaction, so its
  pin renews only on a new native session or a fresh-context run. Opencode and Muse don't pass
  runtime instructions, so they don't get it.
- **Why there:** the turn input is the one value every adapter receives, and
  `buildRuntimeInstructions` is where cursor and ACP already rebuild and re-send their runtime
  text; Claude's system-prompt append and Codex's `additionalContext` are each built once in their
  adapter.
- **Core edits:** `ProviderSessionManager.ts` (one map where it opens the runtime),
  `provider-core` `ProviderAdapter.ts` (the optional `threadInstructions` field) and
  `runtimeInstructions.ts` (appends it), one field in the cursor and ACP adapters' calls,
  `ClaudeAdapter.ts` (the append, and the soul in the key that reopens the query) and
  `CodexAdapter.ts` (one call), and `ElectronShell.ts` (the exact
  `obsidian://open` link shape).
- **Tests:** `agentSoul/soulFile.test.ts` (a real git vault: committed vs pending, missing, cap,
  symlinks, invalid slug, history), `pins.test.ts`, `delivery.test.ts` (each adapter's delivery and
  the Codex split), `AgentSoul.test.ts` (pin until compaction, pending vs applied, restart),
  `soulDialog.logic.test.ts`, and `apps/desktop/src/personal/obsidianLink.test.ts`.

Files: `apps/server/src/personal/agentSoul/`, `apps/server/src/personal/agentRoles.ts`, `apps/web/src/personal/agents/`, `apps/desktop/src/personal/`, `apps/server/src/orchestration-v2/ProviderSessionManager.ts`, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`, `packages/provider-core/src/server/ProviderAdapter.ts`, `packages/provider-core/src/server/runtimeInstructions.ts`, `packages/provider-cursor/src/server/adapter.ts`, `packages/provider-acp/src/server/adapter.ts`, `apps/desktop/src/electron/ElectronShell.ts`

### `peek`

Option-click a sidebar row, or Option+Enter in Cmd+K, to read and reply to a thread without
leaving the one you're in.

- **Hooks:** `PersonalHost` mounts the dialog and listens for Option-click / Option+Enter on rows
  (no upstream edit); `CommandPalette.tsx` passes the highlighted item to
  `handlePersonalPaletteKeyDown`. The dialog embeds upstream's `ChatView` the way
  `WorkflowThreadPane` does.
- **Why there:** a window listener inside the mount point needs no sidebar edit; the palette's
  key handler is already a filter call.

Files: `apps/web/src/personal/peek/`, `apps/web/src/components/CommandPalette.tsx`

### `vimScroll`

Ctrl+D / Ctrl+U scroll the thread half a page (Mac only; outside text fields, except the composer
in vim normal mode).

- **Hooks:** none in upstream files. `PersonalHost` mounts a window key listener.

Files: `apps/web/src/personal/vimScroll/`

### `composerRow`

The composer's bottom row has one job, sending, so nothing sits beside Send by default. The
dictation mic is off: voice calls replace dictation. Settings › Personal › Composer › Show
dictation button brings it back, left of Send; while it is off, the dictation shortcut does
nothing either. While a call runs it never shows: the call holds the microphone, and the call
unit's Mute already uses the mic icon. The call itself sits before the model picker
(`voiceCall`). Only the chat composer changes; other text fields keep their own dictation.

- **Hooks:** `ChatComposer.tsx` imports `composerRow`, reads `useShowDictationButton()` into
  `dictationDisabled` (which gates the mic, the shortcut and the speech session), and renders
  `ComposerSendSideControls` in place of its `speechControls`.
- **Why there:** only `ChatComposer` holds the send group's children and the dictation gate.
- **Tests:** `composerRow/ComposerSendSideControls.browser.test.tsx` (no mic by default, the mic
  back when switched on, nothing beside Send during a call); `remote-env-check.mjs` checks the
  row in William's configuration.

Files: `apps/web/src/personal/composerRow/`, `apps/web/src/components/chat/ChatComposer.tsx`

### `composerVim`

Vim normal and insert modes in the composer, opt in from the palette or Settings › Personal. Esc in insert mode enters
normal mode only after the composer's own Esc (menus, suggestion, held send) declines it; Esc in
normal mode passes through to the chat.

- **Hooks:** `ComposerPromptEditorTiptap.tsx` adds `ComposerVimExtension` to the editor's
  extension list; the "Toggle composer vim mode" palette item comes through
  `usePersonalPaletteItems` (`CommandPalette.tsx`).
- **Why there:** the extension list is the editor's own extension point; one entry.

Files: `apps/web/src/personal/composerVim/`, `apps/web/src/components/ComposerPromptEditorTiptap.tsx`, `apps/web/src/components/CommandPalette.tsx`

### `notifications`

Only threads that need William notify. A finished thread never toasts, pops up, chimes or pushes
to the phone; one that needs input still does.

- **Hooks:** `ThreadNotificationCoordinator.tsx` gates `present` with `notifiesPersonally`;
  `relay/AgentAwarenessRelay.ts` calls `attentionOnlyRelayState`
  (`apps/server/src/personal/attentionOnlyPush.ts`), which publishes a finished thread as the
  clear state. `AgentAwarenessRelay.test.ts` provides `AttentionOnlyPush` as `false`, so
  upstream's tests of completion pushes (holds, retries, tombstones) keep running.
- **Why there:** each is the single place its channel decides what to present, so one gate covers
  toasts, popups and chimes, and one call covers every phone push.

Files: `apps/web/src/personal/notifications/`, `apps/server/src/personal/attentionOnlyPush.ts`, `apps/web/src/components/ThreadNotificationCoordinator.tsx`, `apps/server/src/relay/AgentAwarenessRelay.ts`, `apps/server/src/relay/AgentAwarenessRelay.test.ts`, `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts`

### `workItems`

Each thread's list of work items in flight (W1, W2…), kept by agents through MCP tools and by
outside jobs through `bin/t3-items`, shown in a strip above the composer, replayed to the agent
every turn, with wakes, event follow-ups and decision cards. Details: Work items below.

- **Card lifecycle:** each decision card has one record in the item store (`decision_cards`:
  state, reason, raised and expiry times, and a history of events), which every path reads.

  | State      | How it gets there                                                                                                                      | What the thread and agent see                                                                                                                    |
  | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
  | open       | `t3_request_decision`; asking again at the same revision amends it in place                                                            | The card above the composer and on the Work page, and the input icon on its thread's row; no notification (below). An amendment changes the text |
  | answered   | William answers on the card, or in chat through `t3_record_answer`                                                                     | The queued follow-up `Work-item decision for <item id>, revision N.`; a changed item adds the stale-answer sentence                              |
  | dismissed  | William dismisses it                                                                                                                   | Nothing; asking again reopens it                                                                                                                 |
  | withdrawn  | `t3_withdraw_decision`, `bin/t3-items withdraw`, or the item moving to done or dropped by any writer (reason `item closed (<status>)`) | One quiet row, `Withdrawn: <reason>` (or `Card withdrawn`); nothing goes to the agent; the item's status stays                                   |
  | superseded | Asking after the item changed                                                                                                          | One quiet row on the old card, `Replaced by a newer card`, and the new card                                                                      |
  | expired    | `expiresAt` passed                                                                                                                     | The quiet row `Withdrawn: expired`, and one wake row for the asking thread (`Decision expired W3 …`) to re-ask or decide without it              |

- **Asking files the item:** an item becomes `waiting on William` only through a card.
  `t3_request_decision` takes `needs` (`input`, `review`, `go`, `do`; `rules.ts` `askOnItem`) and an
  optional `due` date, and sets them with the status in the same write; `review` and `do` cards
  must carry an attachment, and every option on a `review` or `go` card an `intent` (`approve`,
  `decline`, `changes`, `later`; `checkAsk`). The card record keeps the options with their intents
  (`decision_cards.options`); the thread's card shows only labels and descriptions. `item_add`, `item_update` and the CLI refuse that status
  directly.

- **What an answer does to its item** (`rules.ts` `answerOutcome`, one rule on every path: the
  card in the chat, the Work page, `t3_record_answer`, and `bin/t3-items answer`):

  | Answer                                                                                                                                                                      | Item                                                                                    |
  | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
  | On a `review` or `go` card, a clicked option with an intent: `approve` (any label, such as "Ship both" or "Look alone without the shortcut") or `decline` ("Keep current")  | Done; the owner's follow-up is the label, so it knows which scope                       |
  | On a `review` or `go` card, a clicked option with intent `changes`                                                                                                          | Stays waiting as feedback (the row below)                                               |
  | On a `review` or `go` card, a clicked option with intent `later`                                                                                                            | Stays waiting, as Later                                                                 |
  | Later, Not now, Remind me… (`isLaterAnswer`)                                                                                                                                | Stays waiting; wakes the owner at the time the answer names, else 9:00 the next morning |
  | A question back: ends in "?", or "More context…" (`isClarification`)                                                                                                        | Stays waiting; the owner answers and asks again                                         |
  | On a `do` card, anything but Done or a cancellation ("pause", "tonight")                                                                                                    | Stays waiting; a time the answer names becomes the owner's wake                         |
  | On a `review` or `go` card, anything but the rows above and below: a revision request, a conditional yes ("yes but fix X"), "OK", "fine", a typed copy of an option's label | Stays waiting; the owner gets his words once, verbatim, marked feedback, not approval   |
  | A standalone yes (`isApprovalAnswer`: Yes, Approve, Ship it, Ship both, Approve and send, Go, Done, LGTM, Merge; any case, trailing punctuation or emoji)                   | Done                                                                                    |
  | A standalone no (`isDeclineAnswer`: No, Reject, Decline, Don't ship, Keep current, Keep it as is)                                                                           | Done                                                                                    |
  | A cancellation ("Cancel", "Drop it", "Never mind"; on `review` and `go` only alone or before a comma, so "Drop the pricing paragraph" is feedback)                          | Done                                                                                    |
  | On an `input` card or one with no `needs`, anything else; Done ("Mark done") on a `do` card                                                                                 | Done                                                                                    |

  A label alone never approves. Only a click carries an intent: the web card (in the chat and on
  the Work page) and the phone send the clicked option's index beside the answer
  (`@t3tools/shared/personal/decisionCards` `decisionAnswers`, key `choice`), and the hook
  (`Rules.clickedIntent`) takes the intent of the stored option at that index only when its label is
  the answer, so a click from a card amended since counts as words. Typed words, `t3_record_answer`
  and `bin/t3-items answer` send no index, so a label typed or named in chat is read as words.
  A click on a card raised before intents, or an option without one, is read as words too.

  The rule reads only the answer's text, the card's `needs` and the clicked option's stored intent,
  so it is the same for every provider. The answer goes on the item (`answer`, shown by `item_list` and the CLI) either way, and on the
  requester's done wake and the owner's revisit wake (`William answered "…"`), so the first wake
  carries his words. An answer that keeps the item waiting moves it to a new revision, so asking
  again raises a new card. Revisit times (`revisitAtFrom`) read an ISO time, "in 2 hours",
  "tonight", "tomorrow afternoon", a weekday, "next week" or "this weekend", in the server's local
  time. Opening a card's link or attachment sends nothing. `bin/t3-items answer` closes the open
  card as answered for the server to take down (`Answered: "…"`); `bin/t3-items ask` raises a card
  on a scratch store only, for fixtures.

- **Answers given in chat:** William often answers an ask in a chat (usually David's) rather than
  on the card. `t3_record_answer` (item id, or ref in the caller's thread; his answer; the message
  that gave it, by default his latest in the chat) sends the same `runtime-request.respond` a typed
  answer sends (no `choice`), so the card, item status, Later handling and the owner's wake are a
  typed answer's. It adds
  `chatSource` to the answers (`CHAT_SOURCE_KEY`): `From William in chat, via [<thread
  title>](<thread link>) (message <id>): "<his words>"`, which the answer hook writes on the card's
  `answered` history event and under the answer in the owner's follow-up. T3 links open threads,
  not single messages, so the line carries the message id and quotes his words. Guards in code
  (`rules.ts` `chatAnswerCard`, `chatAnswerProblem`): the item has an open card; the message exists
  in the calling thread, was typed by William (`createdBy: user` from web or mobile, with no sending
  thread, scheduled task or linked sender), and is newer than the card's question (raised or last
  amended). The description says to record only an answer he gave. Every provider gets it from
  the T3 MCP server; Qwen Local's `pi-qwen` allowlist names it.

- **Card attachments:** a card can carry the thing being decided (`attachment`): one page (an
  html_render attachment id, or an `.html` path prepared as html_render prepares one), image or
  verbatim text, plus up to six Open links. `resolveCardAttachment.ts` copies a local page or image
  into the attachment store under the thread (full-access threads only), so the card shows what was
  asked about even if the file changes. The card record keeps the attachment (`decision_cards.attachment`,
  JSON), and `GET /api/personal/work-items/decision-attachment?requestId=` serves it with its
  markdown copy. That copy (`attachmentFallback` in `cardAttachments.ts`) ends the card's question
  text, so a client that renders only the question shows it: the phone shows the text in full in a
  code block, the Open links as links, and a line naming the page or image. The web card strips the
  copy and renders the attachment below the options (`CardAttachment.tsx`): text whole in a
  scrolling box (rendered when it is markdown, `looksLikeMarkdown`, with a Source toggle), a page in html_render's frame, an image, each expanding in place; Open buttons sit
  beside the title and open a URL in the preview (or browser) and a file in the side panel. Text is
  never cut; over 100,000 characters the tool refuses and asks for a page.

  A click on a withdrawn, superseded or expired card (a stale window, the phone) is refused with
  `This card was withdrawn: <reason>`, shown on the card, and sends nothing. Words typed on a card
  that leaves before they are sent are kept per item (`decisionCards.ts` `unsentAnswers`): the
  item's next card starts from them, marked as written for the earlier card, and an item with no
  open card shows them as `Not sent` with Copy and Dismiss, so they never vanish.

  **Minimize:** above the composer, the chevron beside the card's X folds it to one row: the
  title, "Waiting on you" (or "3 cards waiting on you" when the thread has several), and "Draft
  kept" when an answer is typed. Clicking the row, or Enter on it, expands it. It is compact, never
  hidden, and the draft stays in the card while folded. The state is per card and revision
  (`cardMinimize.ts`, keyed by environment, thread and request id `decision:<item>:<revision>`),
  kept in local storage (`t3-personal:decision-cards-minimized`, the newest 200), so it survives
  switching threads and reloading, and a new card or revision shows expanded. The Work page's card
  doesn't fold. The phone app's card has its own tap-to-collapse header and a 40% height cap, not
  persisted (`apps/mobile/src/personal/decisionCard/DecisionCard.tsx`).

  **Paging:** when a thread has more than one open card, the card above the composer shows
  "2 of 4" between previous and next in its title row (desktop: chevrons, and the left and right
  arrows while focus is in the card but not in its answer field; phone: chevrons). The cards stay
  oldest first; paging only changes which one is in view, for this window, and never answers,
  dismisses or reorders anything. The position is kept per thread in memory
  (`createCardPositions` in `packages/shared/src/personal/decisionCards.ts`) and follows the card
  by item, so a revision stays in view; once the card in view closes, the next one takes its place
  (`cardInView`). The Work page's card is always the selected item's and has no pager; its list
  already pages. `CardPager.tsx` holds the desktop control.
  `t3_list_decisions` and `bin/t3-items decisions` list open cards with their age. A withdrawal
  made outside the thread lock (the CLI, an item closing, expiry) marks the card closed in the store
  at once, so a late answer is refused from then; the five-second wake check takes the card down
  with an `extension.dispatch` close command. The tool takes it down immediately.

- **Hooks:** `server.ts` adds `WorkItems.layer` and `WorkItemsHttp.layer`;
  `mcp/McpHttpServer.ts` registers `WorkItemsToolkit` (which includes `t3_request_decision`,
  `t3_withdraw_decision`, `t3_record_answer` and `t3_list_decisions`) beside `layerTools`, with upstream's
  `HtmlRender.layer` for a page attachment; `mcp/toolkits/thread/handlers.ts` has `t3_pending_request` refuse a decision
  card; `ChatView.tsx` mounts `WorkItemsStrip`, which renders the decision card after the strip;
  `chat/usePendingThreadRequests.ts` leaves decision cards out of upstream's question panel.
- **Why there:** the area above the composer has no slot, so the strip mounts in `ChatView`; the
  toolkit registers beside upstream's so the agent-context budget still measures only upstream's
  tools.
- **Core edits:** all of them call `personal/workItems/orchestratorHooks.ts`, which does nothing for
  anything that is not a decision card or a work-item wake.
  - `packages/contracts/src/orchestrationV2.ts` adds one generic internal command,
    `extension.dispatch` (`commandId`, `threadId`, an opaque Json `payload`). Only the orchestrator
    can commit events under the thread lock with a command receipt, and a decision card has to be
    a real pending runtime request: that is what keeps it non-blocking, survives restarts and
    makes the relay push "waiting for input" to the phone. Nothing else needs contracts: a
    decision's item and revision ride in its request id (`decision:<item id>:<revision>`) and so
    in its answer's message id (`async-answer:<request id>`), and a wake's item references live in
    the item store keyed by its message id (`personal-work-item-batch-message:<batch>`), with a
    `system` notification source. A generic upstream seam (extension commands) is the candidate PR.
  - `Orchestrator.ts`: one-line hooks plan `extension.dispatch` (`Personal.plan`: open, amend or
    take down a card), refuse a late answer to a withdrawn card with its reason before upstream's
    bare not-pending refusal (`Personal.respond`), shape a decision answer into a queued follow-up
    and queue its close effect (`Personal.answer`), revalidate a
    queued work-item wake at dispatch and when its run starts (`orStaleWake`, `orCurrentWake`,
    `isStaleWake`, `refreshWake`), let those commands commit no events (`allowsNoEvents`), and
    keep work-item cards open when William settles their thread (`cancelledBySettle`), so an
    answer from the Work page still wakes a settled owner.
  - `ProviderTurnStartService.ts` wraps the turn text in `WorkItems.withTurnContext` (the
    state-of-play block) and prefixes a decision answer with `Work-item decision for <item id>,
    revision N.`: the provider's text is built only there.
  - `ThreadManagementService.ts` carries a wake's notification onto the stored message.
  - `ProjectionStore.ts` leaves work-item cards (`decision:` request ids) out of the thread
    shell's pending request, in its SQL and its projection path. The shell drives desktop
    notifications and the phone relay's push, so one filter at the source keeps cards silent:
    nothing pings William. The sidebar still marks a card's thread with the input icon, read
    apart from the shell: `GET /api/personal/work-items/open-cards` lists the threads with an open
    card, and `decisionThreadsStore.ts` (mounted by `PersonalHost`) polls it every 15 s and when
    the window shows. Ordinary questions keep their signals. Settlement still
    counts every pending request in its own SQL, so a thread with an open card doesn't settle.
  - `EffectOutbox.ts` and `EffectWorker.ts` add a `decision.close` effect (schema in
    `schemas.ts`, runner in `decisionEffect.ts`), so closing the item revision commits with the
    answer through upstream's durable outbox instead of a fork-side write a restart could lose.
- **Tests:** `personal/workItems/needs.test.ts` covers the answer classifier (approvals,
  feedback, declines, intents, clicked versus typed, the intent check on new cards); `personal/workItems/decisions.test.ts` runs a decision through the real orchestration
  runtime across two restarts, and each lifecycle state (withdrawn, auto-withdrawn on done and
  dropped, expired, amended, superseded, answered, late answers, attachments, answers recorded
  from chat and their refusals, option intents clicked and typed, two answers queued in one thread); `WorkItems.test.ts` covers wakes and their revalidation hooks;
  `cardAttachments.test.ts` the attachment's schema, checks, markdown copy and file copies;
  `apps/web/src/personal/workItems/decisionCards.test.ts` covers the question-panel filter and the
  copy's stripping, `DecisionCardView.browser.test.tsx` the card's failure state and each
  attachment kind, `cardMinimize.test.ts` and `DecisionCardMinimize.browser.test.tsx` minimize
  (per revision, the kept draft, expand by key, then answer), `CardPager.browser.test.tsx` paging
  (buttons, arrow keys, the answer field, answered moves on, one card shows none), and `decisionThreadsStore.test.ts`
  and `workIndex.test.ts` the card threads the sidebar reads.

Files: `apps/server/src/personal/workItems/`, `apps/web/src/personal/workItems/`, `bin/t3-items`, `apps/server/src/server.ts`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/mcp/toolkits/thread/handlers.ts`, `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`, `apps/server/src/orchestration-v2/Orchestrator.ts`, `apps/server/src/orchestration-v2/ThreadManagementService.ts`, `apps/server/src/orchestration-v2/EffectOutbox.ts`, `apps/server/src/orchestration-v2/EffectWorker.ts`, `apps/server/src/orchestration-v2/ProjectionStore.ts`, `packages/contracts/src/orchestrationV2.ts`, `apps/web/src/components/ChatView.tsx`, `apps/web/src/components/chat/usePendingThreadRequests.ts`

### `workPage`

Look up any work item across every thread and answer what waits on William: a Work page with a
pull-only inbox, Cmd+K results, and a filter field in a long strip. No count in the sidebar, no
notifications: William walks the pile when he chooses. A thread showing a card has the input icon
on its row (`workItems`).

- **The page** (`/work`, `personal/work/WorkPage.tsx`) searches title, note and ref, filters by
  status (Open by default; Waiting on you, Worker on it, Blocked, Closed), owner and requester,
  and keeps them in the URL. Rows list waiting on William first, then most recently updated:
  ref, title, status, owner thread, requester, worker thread and age; under 48rem the columns fold
  into one line under the title.
- **The inbox** is Waiting on you. An item waits only through a card, which says what it `needs`
  (`input`, `review`, `go`, `do`) and may carry a `due` date. "Kind of ask" filters by need, with
  counts (`needs` in the URL). It reads the server's answerable view (`answerable.ts`): an ask
  William can answer now has a current card (raised at the item's revision) and no future wake,
  sorted by real deadline, then how many items it unblocks, then oldest. Each row shows its need, a
  due chip (highlighted today, tomorrow or overdue), 📎 when the card has an attachment, and the
  card's question under "Next action". Under All, items a wake defers list under "Deferred", even
  past due, and those with no current card under "Awaiting its agent".
- **Master-detail:** clicking a row, or j/k (arrows) then Enter, selects it; the list stays on the
  left and the pane on the right (`WorkDetailPane.tsx`) shows the card (`WorkItemDecisionCard`,
  the same card as above the composer) with its attachment, the card's first linked file in T3's
  file viewer (`FilePreviewPanel`: images, video, PDF; a markdown file such as a brief's
  `index.md` renders as chat markdown, with Source opening the viewer, since the viewer's own render
  switch is a preference shared with every thread), and the note. Answering there refreshes the
  list and opens the next ask (`nextAsk`: the next row with a card below it, else the nearest
  above), with "Answered W20: …" over it; with no ask left the pane shows "Answered: …"; Esc clears the selection; "Open thread" opens the
  owner thread with the item's details in the strip. Under `md` the pane replaces the list.
- **Cmd+K** lists up to six open items matching the query as "Work items", under the threads, and
  "Work" opens the page. A word shaped like a ref (`w12`) matches only that ref.
- **The strip** shows a filter field once it holds more than six items, and a row's title opens
  its details in place.
- **Server:** `GET /api/personal/work-items/all` (`closed=1` adds the 100 most recently updated
  closed items) returns every thread's items and the titles of the threads they name, read from
  the projection in one statement (`workIndex.ts`, `WorkItems.workIndex`). The web asks every
  connected environment and merges the answers (`workIndexStore.ts`), polling every 15 s while the
  page or the palette is open.
- **Hooks:** `SidebarChrome.tsx` renders `<WorkNavItem Item={SidebarUtilityItem} />` in the
  utility row; `mainAppLocation.ts` counts `/work` as a utility page; `routes/_chat.work.tsx`
  mounts the page and `routeTree.gen.ts` lists it (generated: regenerate on a conflict). The
  palette needs no upstream edit: the rows ride in through `usePersonalPaletteItems`, and
  `filterPersonalPaletteGroups` takes them out of the commands and adds the "Work items" group.
- **Why there:** upstream's utility pages are file routes reached from inline JSX with no
  registry, so the page costs a route file and one entry in each list.
- **Tests:** `workSearch.test.ts` (search, filters, ordering, palette matches, strip filter, URL),
  `workInbox.test.ts` (counts, grouping, due order and urgency, keyboard moves, the next ask),
  `workIndex.test.ts` (the server's index and its batched title lookup),
  `paletteGroups.test.ts`, `WorkPage.browser.test.tsx`, and the palette's
  `CommandPalette.browser.test.tsx` (an item found by ref).

Files: `apps/web/src/personal/work/`, `apps/server/src/personal/workItems/workIndex.ts`, `apps/web/src/routes/_chat.work.tsx`, `apps/web/src/routeTree.gen.ts`, `apps/web/src/components/sidebar/SidebarChrome.tsx`, `apps/web/src/components/sidebar/mainAppLocation.ts`

### `threadTools`

Per-thread switches for the MCP servers a thread's agent gets, with per-server defaults, what each
server costs a prompt, named tool sets, launch switches for new threads, and agents turning their
own tools on mid-turn.

A thread's switches ride in upstream's `toolOverrides.mcpServers` as `<id>` or `<id>/<tool>`, so
they persist, sync and restart sessions like T3's own server switches.
`<state>/personal/thread-tools.json` holds per-server defaults (`"off"` = opt-in), the servers each
provider reported (and which providers load one where T3 can't switch it), each server's size,
named sets (`"sets": {"email": ["claude_ai_gmail", …]}`)
and the servers a scheduled task's new thread starts with (`"scheduled": {"<taskId>": "email"}`, a
set name or a list). A default covers every server: the ones a provider
loads itself (Claude's config, claude.ai connectors, `--chrome`; Codex's config.toml servers,
stdio and HTTP) and the ones T3's settings define, such as fusion. A T3-managed server defaulted off is left out of the
session and listed as off, with T3 and its URL as its source. A default applies to every thread
without its own switch, running ones included, on their next turn.

The composer's Thread tools menu lists T3's servers and the provider servers the thread's own
provider loads (a Codex-only server is not in a Cursor session), each by a readable name ("Gmail" for
`claude_ai_gmail`), its source as dim metadata, its two sizes ("49 · 28.6k": up front, then the
full size dimmer) over a bar of the full size on a shared scale, and its switch in one column;
long text truncates with the full text on hover. Up front is what the thread's own provider pays
each turn (`upfrontFor` in `defaultTools.ts`, from the composer's provider): Claude and Codex
defer MCP tools behind tool search, so they pay the server's up-front part; Cursor lists every
tool and pays the full size; Antigravity reaches T3's own tools through `tool_search` and
`tool_call` but lists other servers in full. Full is what a tool costs once loaded. A figure that
isn't Claude's own count for a Claude thread reads "≈ … est.". Its header totals both for the
servers on for the thread, T3's own included, over one thin bar of full sizes split by server, and
counts the ones whose size is unknown. Settings › Personal shows the full size alone, with one line
per provider on what it pays up front. While the thread works the switches stay live: a switch
flipped then waits for the turn to end, reads "· next turn" under its name and shows the state it
will take, and the header reads "Applies on the next turn".

A server's full size is a property of its definitions, so one count serves every provider. Claude
counts it: when a Claude session's init frame shows a server with no size, an estimated one, or
one whose tool count changed, the init hook asks the live query for `getContextUsage({ detail:
"full" })` in the background (at most once a minute) and stores each server's tokens: every tool
definition plus its instructions, and the part Claude puts in the prompt up front. Codex estimates
it: when a Codex server finishes starting and has no size, the adapter's startup hook lists every
server with its tools (`mcpServerStatus/list`, at most once a minute) and `estimateServerSize`
stores the definitions' JSON length over `CHARS_PER_TOKEN` (2.4, calibrated on T3's own server
against Claude's count of it), with up front as Codex's one deferred-namespace line. An estimate
never replaces Claude's count, and Claude's count replaces an estimate. A server only Cursor or
Antigravity loads shows "unknown": neither reports definitions or counts.

Some servers can't be switched per session, and the menu says so instead of offering a switch
that does nothing. Codex's plugin and app servers (`codex_apps`, the ChatGPT connectors) take no
`mcp_servers.<name>` key, and a key for a server Codex doesn't define fails its config. Cursor
(`~/.cursor/mcp.json`), Antigravity (each T3 profile's `config/mcp_config.json`) and Gemini CLI
(`~/.gemini/settings.json`) load their own files with no per-session way to leave a server out;
`providerConfigs.ts` reads those files on every listing and forgets servers that left them. Such a
server lists as on with its switch disabled and "Set in Cursor's config; can't switch off here"; `thread_tools` refuses to switch it, and no default
turns it off. Cursor's project file (`<repo>/.cursor/mcp.json`) depends on the thread's folder and
isn't read.

| Feature                                            | Claude                                 | Codex                                                                              | Grok (Cursor)                                | Gemini (Antigravity)                             |
| -------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------ |
| Switches and defaults for T3's servers (fusion, …) | yes                                    | yes                                                                                | yes                                          | yes                                              |
| Switches for the provider's own servers            | yes: deny rules, config and connectors | config.toml servers, stdio and HTTP; plugin and app servers listed as can't switch | `~/.cursor/mcp.json` listed as can't switch  | profile `mcp_config.json` listed as can't switch |
| Per-tool switch (`thread_tools` `tools`)           | yes, every server                      | config.toml servers only                                                           | no                                           | no                                               |
| Full size                                          | Claude's count                         | estimated from its listed tools                                                    | from a Claude or Codex session, else unknown | from a Claude or Codex session, else unknown     |
| Up front in the menu                               | Claude's count (tool search)           | ≈ one namespace line per server                                                    | full size                                    | full for other servers; T3's own deferred        |
| "Off in this thread" line                          | `thread_tools` loads up front          | `thread_tools` on the direct registration                                          | every T3 tool is listed                      | `thread_tools` in the proxy's core list          |
| Self-enable and the follow-up turn                 | yes                                    | yes                                                                                | yes                                          | yes                                              |
| Change mid-turn, applied at the turn boundary      | yes: query reopens, resumes            | yes: thread resumes                                                                | yes: ACP session reloads                     | yes: ACP session reloads                         |

William sets the defaults on Settings › Personal (see `personalSettings`), which reads and writes
them through `/api/personal/thread-tools/defaults` (`threadTools/http.ts`) on the first connected
fork server. Before saving an "off", the page lists the open, unsettled threads following the
default whose newest 400 turn items called that server (`dynamic_tool` items named
`mcp__<server>__…` or `<codexName>.…`); "Keep it on for these" gives each idle one its own "on"
switch first. A working thread is skipped, since its switch would wait for its turn end.

The agent tool `thread_tools` reads and sets all of it. With no arguments it is the catalogue:
every server the defaults page lists, T3-managed ones such as fusion included, with the
same readable name, on/off, and source (`thread` switch or `default`), plus the
sets. Servers are named by id, readable name or a unique part ("gmail", "calendar"); `set` turns
a set on and `defineSet` saves one. Its listed description ends with what is off in that thread
("Off in this thread: Gmail, Google Calendar, … (+N more)."). A registered tool's description is
fixed, and a registered name always wins over a tool source's, so the toolkit registers the tool
as `thread_tools_call`, hidden from lists by a list-only visibility, and a tool source built by
`makeListing` (`toolkit.ts`) lists `thread_tools` per session and runs each call through
`thread_tools_call` with its McpToolAccess checks. Both sit in `McpHttpServer` because only that
file may use Effect's `McpServer`. Every provider lists `thread_tools` itself before any tool
search, so the line reaches the model: Claude loads it up front, Codex (which defers MCP tools)
gets it on T3's direct registration (`CODEX_DIRECT_ONLY_T3_TOOLS`), and ACP sessions that defer
T3's tools (Antigravity's proxy mode) get it in `McpToolExposure`'s core list beside
`tool_search`. Switches change only with a session restart, which lists tools again, so the line
is always current and costs nothing per turn.

A change to a working thread's switches waits for its turn to end: William's picker, `bin/t3-tools`
and an agent's `thread_tools` all write it to the pending store (`pendingStore.ts`, kept in
`<state>/personal/thread-tools-pending.json` across restarts). A session's tools are fixed when it
opens, so the change can't reach the running turn. When the turn ends (`run.updated` to a terminal
status), `applyPending` (`selfService.ts`) sets the switches and the session restarts as upstream
does on any `toolOverrides` change: every provider's next turn reopens its session with the new
tools and resumes the same conversation (Claude's query resumes its session, Codex resumes its
thread, ACP providers reload their session, Pi its session file). A queued message has no session
yet, so the orchestrator's tools guard lets the change through past it.

While a change waits it holds the thread's queue (`holdsQueue`, one line in the orchestrator's
queue start), so a message sent meanwhile can't start before the change applies. The composer
sends such a message as the next turn instead of steering it into the running one
(`useFollowUpBehavior`), and a chip beside Send reads "Sends when tools are ready" with "Steer now"
to steer it in anyway. Once the change applies, the queue resumes and the queued message starts
the next turn with the new tools. A change that applying refuses (the session still has
background work) stops holding the queue and waits for the next turn end.

The first turn after a change opens with a one-line note naming it ("[T3: this thread's tools
changed before this turn. Now on: Gmail.]", `withToolsNote`, kept in
`<state>/personal/thread-tools-notes.json` until a turn takes it), so the agent knows the tools are
there. An agent changing its own thread mid-turn gets the reply "Turned on for this thread from
your next turn: Gmail. Finish this turn; a follow-up turn starts automatically with it loaded."; if
nothing is queued when its turn ends, a follow-up "Tools now on: Gmail. Continue where you left
off." starts the next turn instead of the note, shown as the quiet row "🔧 Gmail turned on by the
agent". An agent changing another working thread gets "… The thread is working; it applies when its
turn ends." A worker gets its caller's switches at `t3_thread_launch`; to give it others, launch it
without a message, set its tools, then send the task.

Fresh threads outside an agent: a scheduled task's launch takes the switches `scheduled` maps to
its id. Code outside T3 uses `bin/t3-tools`: `overrides --set email --on slack` prints the
`toolOverrides` for its own `thread.create`; `set-tools --thread <id> --on gmail --set email
--token-file <path>` sets a thread's switches through `POST /api/personal/thread-tools/thread`
(operate scope; a working thread's wait for its turn end), the route the picker uses too, and
whose GET reads the thread's waiting change; `sets`, `define-set` and `servers` read and edit the
file.

- **Hooks:** web: `chat/ComposerControlsBar.tsx` mounts `PersonalComposerControls`, which renders
  `ThreadToolsMenu` beside the model picker; `composerRow`'s `ComposerSendSideControls` renders
  `PendingToolsChip` beside Send, and `ChatComposer.tsx` passes its send-while-working default
  through `useFollowUpBehavior` (one line); the palette's "Thread tools…" submenu and "Default tools…" item (which opens Settings ›
  Personal) come through `CommandPalette.tsx`. Server: `server.ts` adds `ThreadToolsHttp.layer` (routes and the
  self-service follower);
  `mcp/resolveAgentTools.ts` calls `withThreadNativeBlocks` (blocks, and T3-managed servers
  defaulted off dropped) and `withNativeServerRows` (which also reads the providers' own MCP
  files); `mcp/McpHttpServer.ts` registers the
  `thread_tools` tool with its list-only visibility, the per-session listing source and the store;
  `mcp/McpToolExposure.ts` lists `thread_tools` in deferring ACP sessions' core set;
  `scheduledTasks/ScheduledTaskService.ts` spreads `scheduledTaskToolOverrides(task id)` into a
  task's thread launch; `provider/agentContextBudget.json` counts the extra tool.
- **Why there:** a thread's server list is resolved in one place, so the blocks and defaults apply
  where it is built; the composer bar is the only control row beside the composer; a scheduled
  task's thread is launched only in `ScheduledTaskService`, and switches given at `thread.create`
  are in place before the first turn.
- **Core edits:** `ClaudeAdapter.ts` (`withClaudeNativeBlocks` deny rules; `recordClaudeInit`,
  which also starts the size count; the query session's optional `contextUsage`, which wraps the
  SDK's `getContextUsage`) and `CodexAdapter.ts` (`codexNativeBlockConfig`;
  `withCodexConfigServers` where it reads its config's servers; `recordCodexServerReady` on a
  server's startup), one call each into `personal/threadTools/providerHooks.ts`: each provider's
  own server list, session config, notifications and live query exist only inside its adapter.
  `packages/provider-core/src/server/mcpSession.ts` adds the optional `nativeBlocks` field to
  `McpProviderSessionTools`, the one value the server hands each adapter, and `thread_tools` to
  `CODEX_DIRECT_ONLY_T3_TOOLS`, the one list that puts a T3 tool on Codex's direct registration
  (`CodexAdapter.test.ts` spells that list out). `Orchestrator.ts`: `startNextQueuedRun` returns
  while `Personal.holdsQueue` (the waiting change), and the `thread.tool-overrides.set` guard
  counts active runs only, not queued ones. Queued runs and the tools guard live only in the
  orchestrator, under its thread lock.
- **Tests:** `threadTools.test.ts` (blocks, listing, defaults, sizes), `selfService.test.ts` (the
  off clause and its cap, names and sets, scheduled launch switches, pending-then-apply with the
  follow-up and its row, a change pending through the turn and flipped back, applied at the turn
  boundary with the queued message started and the note taken once, the note waiting for the
  next turn, a refused change releasing the queue, a T3-managed server),
  `allProviders.test.ts` (the estimator and its calibration, estimate against count, Codex's
  server list and HTTP config keys, the can't-switch rows and refusals, the providers' MCP files,
  `thread_tools` listed where T3 defers), web `defaultTools.test.ts` (up front per provider) and
  `pendingTools.test.ts` (a send while a change waits queues, Steer now, its reset).

Files: `apps/server/src/personal/threadTools/`, `apps/web/src/personal/threadTools/`, `bin/t3-tools`, `apps/web/src/components/chat/ComposerControlsBar.tsx`, `apps/web/src/components/CommandPalette.tsx`, `apps/server/src/server.ts`, `apps/server/src/mcp/resolveAgentTools.ts`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/mcp/McpToolExposure.ts`, `apps/server/src/scheduledTasks/ScheduledTaskService.ts`, `apps/server/src/provider/agentContextBudget.json`, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts`, `packages/provider-core/src/server/mcpSession.ts`, `apps/server/src/orchestration-v2/Orchestrator.ts`, `apps/web/src/components/chat/ChatComposer.tsx`

### `memoryRecall`

A new thread's first message carries what the vault's startup search would have found: the vault
notes, T3 threads and other threads' open work items it is about, after the user's words in one
`<recalled_context>` block marked as background data. Later turns add nothing. Agents search
mid-thread with the `vault_search` tool, and find other threads' open items with `item_list`'s
`query`. Off by default; Settings › Personal › Memory recall holds the switch and the two lifts.

- **What qualifies:** one vault-search query per paragraph of the message (short paragraphs join
  the next; at most four, keeping the last). A hit counts by its lift, how far its cosine beats
  the median of the same query's matches: memory notes against the `memory/` folder's matches
  (0.08, at most three), other notes against the whole vault's (same lift, four notes in all),
  threads from the last 30 days against the thread search's (0.095, at most three, never the
  thread itself or a subagent). `memory/MEMORY.md` and `memory/dreaming/**` are never recalled or
  returned. Open items match by keywords (`workItems/itemMatch.ts`): the message uses at least two
  of an item's title words and 60% of them; at most three, other threads only, closed ones never.
- **Failure:** vault-search is `http://127.0.0.1:8096` (`T3_PERSONAL_VAULT_SEARCH_URL` overrides
  it). Down, or slower than 500 ms, the turn goes out without notes or threads and never waits.
- **What the agent sees:** each note's description (read from the file when the matched chunk
  lacks it; else its filename), full path and up to
  1,200 characters of the matching chunk; each thread's title, `t3-thread://` link and last
  update; each item as `W28 · MCP servers · waiting on William · owned by [thread](link)`.
- **What William sees:** under the first message, one quiet line, "Recalled 2 notes, 1 thread",
  that opens to the notes (each opens in the side panel), threads and items (each opens its
  thread). `TimelineUserMessageRow.tsx` mounts it through `PersonalMessageLines`, beside the
  agent notes line (`agentDelivery`). `RecalledContextLine` reads `/api/personal/memory-recall/thread?threadId=` and asks
  again a few times while a just-sent message's recall lands.
- **Per provider:** the block is part of the turn text, so Claude, Codex, Grok (Cursor), Gemini
  and Antigravity (ACP) and Pi all get it. `vault_search` (569 bytes) loads up front for Claude
  (`alwaysLoad`), on Codex's direct registration (`CODEX_DIRECT_ONLY_T3_TOOLS`), in a deferring
  ACP session's core list (`McpToolExposure`), and eagerly for Pi's OpenAI-compatible models. Qwen
  Local's slim set is the `--tools` allowlist in its local launcher (`pi-qwen`), which lists
  `mcp__t3-code__vault_search`. That launcher and the rest of the Qwen Local profile (effort
  levels, output budgets, context window) live in `scripts/personal/qwen-local/`.
- **Hooks:** server: `server.ts` adds `PersonalMemoryRecall.layer` (store
  `<stateDir>/personal/memory-recall.sqlite`: the switch, the lifts, and what each first message
  got; routes GET/POST `/api/personal/memory-recall` and GET `…/thread`; drops a thread's rows on
  `thread.deleted`). The turn hook is `WorkItems.withTurnContext` (`orchestratorHooks.ts`), which
  now runs recall before the state-of-play block; `ProviderTurnStartService.ts` passes it the
  provider message. `McpHttpServer.ts` registers `VaultSearchToolkit` beside `WorkItemsToolkit`.
  Web: `TimelineUserMessageRow.tsx` mounts `RecalledContextLine`; `PersonalSettingsPanel` renders
  `MemoryRecallSection`.
- **Why there:** the turn hook is the one place every provider's text is built; the user row has
  no slot under it.
- **Core edits:** `ProviderTurnStartService.ts` passes the message to the existing hook (one line);
  `provider-core` `mcpSession.ts` adds `vault_search` to `CODEX_DIRECT_ONLY_T3_TOOLS`, the only
  way to list a T3 tool directly to Codex (`CodexAdapter.test.ts` spells the list out).
- **Tests:** `memoryRecall/recall.test.ts` (paragraph queries, lift, caps, exclusions, the block),
  `noteTitles.test.ts` (a note's title from its description on disk),
  `MemoryRecall.test.ts` (a fake daemon on a real socket: first message only, retries, off, down,
  slow), `vaultSearchTool.test.ts` (hits from the fake daemon, the listings, the 1 KB cap),
  `workItems/itemMatch.test.ts` and `handlers.test.ts` (the cross-thread query), and
  `apps/web/src/personal/memoryRecall/recallLine.test.ts`.

Files: `apps/server/src/personal/memoryRecall/`, `apps/server/src/personal/workItems/`, `apps/web/src/personal/memoryRecall/`, `apps/web/src/personal/settings/`, `apps/server/src/server.ts`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/mcp/McpToolExposure.ts`, `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts`, `packages/provider-core/src/server/mcpSession.ts`, `apps/web/src/components/chat/TimelineUserMessageRow.tsx`

### `voiceCall`

Talk to a thread. A call hands what William says to the thread's own agent as a normal message,
so it works with every provider, and speaks back short summaries: the agent's reply, "still
working" every 90 s, an approval or question read out with its options, a failed or stopped run.
"Stop" or "cancel that" interrupts a working agent; "yes" or "no" answers a pending approval; an
option's number or label answers a question. Anything unclear is asked again, never guessed.

- **Voice layers (engines):** Settings › Personal picks one, in this order:
  - **Codex subscription** (default, no API key): the server spawns `codex app-server` with
    William's existing Codex login and starts `thread/realtime/start` on a throwaway ephemeral
    thread (`codexEngine.ts`). On a ChatGPT login only WebRTC with realtime `version: "v3"` works
    (websocket needs an API key; v2 and the unversioned call are refused by the AVAS backend). The
    renderer holds the WebRTC audio; the server passes the SDP offer through and returns the
    answer, never a token. The voice model is told to say only a short acknowledgement; each final
    user transcript becomes the request, and any turn the voice starts on its throwaway thread is
    interrupted.
  - **On this computer** ($0, nothing leaves the machine): the renderer finds each utterance
    with energy voice-activity detection over the shared PCM worklet (`packages/shared/src/personal/voiceCall/utteranceDetector.ts`) and
    posts its 16 kHz PCM to `/api/personal/voice/local/hear`; the server transcribes it with the
    speech service's model (Parakeet). The agent's reply is said a sentence at a time as it
    streams into the thread (`settledText` in `relay.ts`; another agent's reply waits until it is
    finished). What the voice says is listed at `/local/speech`, and each item is synthesized the
    moment it is said, one at a time in order, by the model, voice and speed Read aloud uses when
    it reads with a local model (the desktop sends them to the shared voice settings; Kokoro at
    1.1 when none is chosen). A model that takes a speed (Kokoro) speaks at it; for one that
    doesn't (Qwen3-TTS) each item and hear answer carry `rate`, and the client plays clips and
    cues that much faster with the pitch kept. `/local/audio-part` serves an item's MP3 as it is
    synthesized and the desktop appends it to a MediaSource on its audio element
    (`elementPlayer.ts`); `/local/audio` serves the whole clip, which the phone plays. Either way
    the next item is fetched while one plays, so sentences follow with no gap, and a new turn
    drops what was queued, on the server and the client. The model loads and pays its first
    synthesis (Qwen3-TTS 0.6B: about 10 s and 6 s) at call start. When the chosen model isn't
    installed, fails or takes over 10 s to start, the call speaks with Kokoro and the call bar
    says so (`callVoice.ts`); the renderer stops the voice the moment William talks over it
    (barge-in). Bench, run by hand with no audio: `node scripts/personal/voice-speech-bench.ts`.
    Speech must be louder while the voice plays, and an utterance made mostly of the voice's own
    recent words is dropped as echo (`localEngine.ts`).
  - **Barge-in sets aside, a turn drops** (`localVoiceLoop.ts`, desktop and phone): a barge-in
    stops the clip and puts it and its queue aside. Only when the server accepts what he said as
    a turn are they dropped; a cough, an echo spike, or words the server finds to be the voice's
    own resume the clip 0.7 s before the cut (the phone restarts it), then the queue. Replies that
    arrive while he talks wait and play after his turn; none is dropped for arriving then.
  - **Every end of playback is logged** with its reason (finished, barge-in with the mic level and
    the bar it crossed, dropped-for-turn, resumed, superseded, cancelled, error, no-audio, guard,
    hung-up): `POST /api/personal/voice/local/played` writes the server log and the call's lab
    timeline (`playback`), and the desktop console shows each one.
  - **OpenAI API key** (fallback, needs the OpenAI speech key in Settings › Voice): GPT-Live
    (`gpt-live-1.1`) in client-delegation mode (`engine.ts`). Its delegation event carries no
    words, so the broker builds each request from the input transcript up to the delegation's
    offset, waiting up to 0.9 s for the last words (`callSession.ts`). Replayed events are
    deduplicated by `event_id`.
  - Settings › Personal › Voice calls picks the engine and the end-of-turn window, kept on the fork
    server and shared with the phone (`mobilePersonalSettings`); no key is asked for unless the
    API-key engine is chosen.
  - Every command id derives from the call and delegation ids, so a replay never sends twice.
    `VoiceEngine` (`engine.ts`) is the seam: an engine that knows the words sets `text` on its
    delegation event and the broker skips the transcript step. Small talk ("thanks", "okay") is
    not sent to the thread.
- **Phone-call manners** (`callSession.ts`): William's turn ends only after he has been quiet
  for the end-of-turn window (Settings › Personal › Voice calls › Pause before sending, 1.5 s by
  default, sent with the call start). Codex realtime v3 and GPT-Live have no turn-detection
  setting, so the broker waits out the window after the engine's "done" and joins words that
  follow into one message; the local engine's detector uses the same window itself. Silence counts
  from when the client's mic heard him stop; words landing within 1.5 s of that are the late
  transcript of what he already said. Nothing is spoken while he is talking.
- **Dynamic end of turn** (Settings › Personal › Voice calls › Dynamic, `dynamicTurn` in the
  shared voice settings, on by default, applies from the next call): the words decide the wait.
  `turnEnd.ts` (shared) judges the transcript's tail. A short turn (12 words or fewer) waits less
  than the pause: 0.5 s when finished, 1 s with no clear sign. A longer turn is William thinking out
  loud, and the transcriber puts a period at every pause, so a sentence end there waits at least
  the pause and 2 s. Trailing words (a filler, "and", "so", "but", "like", "and then", "or are we",
  "I want you to", an ellipsis or comma), or a long turn's unpunctuated fragment, wait at least the
  pause and 3 s. The server's call judges each finished utterance (Codex, OpenAI key). The local
  loop sends what it heard at 0.3 s of silence as a piece of the turn; the server transcribes it
  with fillers kept and returns `soFar`, the client judges it, and the detector ends the turn once
  the silence reaches the judged wait (an empty last piece, nothing to transcribe). A local turn
  that still ends on trailing words (an older phone build caps the wait at the pause) is held by
  the server for 3 s from the last words heard (`JOIN_TRAILING_MS`), and the next turn joins it
  as one message. Fillers leave the message itself (`clean`). Receipt: `outputs/t3-personal-dynamic-turn/` in the vault. Only replies from his own runs (started by the call's `personal-voice:` messages, or
  spoken into by him) are read out during his exchange; other agents' and workers' updates are
  held and offered once his run finishes ("Two updates came in. Want them?"; yes reads, no drops).
- **Fast answers** (Settings › Personal › Voice calls › Fast answers, `fastAnswers` in the shared
  voice settings, off by default, read at call start, desktop and phone): while the call is live,
  each turn William speaks runs on the thread's own model at low reasoning effort, with a voice
  brief after his words that asks for the answer first, in plain speech, before any tool call, with
  no talk of tools, models, threads or handoffs, and no question he already answered. Record
  updates come after the answer, silently (`[[quiet]]` when nothing new came of them).
  - **Routine or consequential: the agent decides.** Every spoken turn starts fast. The brief
    names what is consequential (code or config changes, messages to people, money, merges,
    deploys, deletions, anything irreversible, research beyond two or three lookups); for those
    the agent says in one sentence what it will do and ends with `[[continue: the task]]`. The call
    queues that as a follow-up message (`personal-voice:<call>:continue-<message>`, `createdBy:
    agent`, `queue_after_active`), which runs at the thread's own effort with the thread's usual
    approvals, and whose outcome is read out when it's ready (its run is William's, like any the
    call starts). Typed messages, wakes and other agents' messages never run fast.
  - **Only the turn's input changes** (`personal/voice/fastTurn.ts`): `turnSelection` swaps the
    effort option for that provider turn; the thread's saved selection, the run, its context and
    the provider session stay as they are. The effort control comes from the model's option
    descriptors (`reasoningEffort` for Codex, `effort` for Claude and Cursor, `thinking` for Pi, an
    ACP agent's `role: "reasoning"` option for Grok and Gemini); a model with no "low" choice runs
    as before and still gets the brief. Claude's live process and ACP sessions keep the last effort
    they were given, so the thread's next turn after a fast one names its own effort explicitly.
  - **Spoken:** the relay takes the markers out and drops chatter sentences (handoffs, delegation,
    workers, tool calls, effort, "another agent", a model named as the means, a signature such as
    "Elios · Area owner"); a sent turn is no longer confirmed with "Sent to the agent."
  - **Shown:** the thread never shows or reads aloud a marker. One shared module,
    `packages/shared/src/personal/voiceMarkers.ts`, parses them for the relay, the desktop and the
    phone. A reply that handed work on shows without its marker, with a muted one-line
    "Continuing: <task, cut at about 80 characters>" under it (`VoiceContinueLine`, web and
    phone); a reply that was only `[[quiet]]` is hidden; a marker still streaming in is hidden
    until it closes. The message text the timeline, copy, share and Read aloud use is the reply
    without markers. Hooks: web `session-logic.ts` builds an assistant message's text without
    markers, and `TimelineAssistantRows.tsx` does the same for streaming text and mounts the line;
    the phone's `ThreadFeed.tsx` does both through `apps/mobile/src/personal/threadFeed/`.
  - **Core edit:** `turnItemPresentation.ts` counts a `[[quiet]]`-only reply as a withdrawn reply,
    one line in `turnItemIsWithdrawnReply`: the one predicate both the desktop's and the phone's
    feeds skip a reply through, so the hidden reply also leaves the answer before it as the turn's
    last message, with its copy, Read aloud and time.
  - Receipt: `outputs/t3-personal-voice-fast/` in the vault.
- **Waiting feedback** (local engine only; Settings › Personal › Voice calls › Waiting feedback,
  `waitingFeedback: "off" | "cues" | "reactions"` in the shared voice settings, `"reactions"` by
  default, shared between desktop and phone, migrating legacy `turnCues` and `voiceReactions`
  booleans cleanly so cues and reactions never overlap):
  - **Quick cues** (`"cues"`, `packages/shared/src/personal/voiceCall/turnCues.ts`): short clips in
    the call's own voice. "Received" ("Got it", "Mm-hm") plays 0.6 s after the server accepts a
    final turn (`hear` answers `turn: true`) if no real reply audio has started; "waiting" ("One
    moment", "Still here") plays once after 10 s of silence while the agent works, then stays quiet.
    Phrases never claim progress or agreement. The server renders each phrase once with the call's
    voice and caches it (`/local/cue`); the client loads the clips one at a time while nothing real
    plays, shuffles them and never repeats one back to back. A cue makes no message, transcript
    line, wake or "Speaking" state; real audio, William's speech, mute, an error, a newer turn or
    hang-up stops it at once, and the next utterance sends the cue's words (`alsoSaid`) so the
    server drops their echo.
  - **Smart replies** (`"reactions"`, `apps/server/src/personal/voice/voiceBrain.ts`): one warm
    `claude -p` process per call (Haiku 5.5, low effort, no tools, MCP, settings or saved session,
    on the signed-in CLI with any `ANTHROPIC_API_KEY` removed) starts at ring time and only fills a
    long wait with one short sentence reflecting the turn ("Got it, asking the agent about the
    build"). `hear` sends the turn to the thread first, verbatim, and starts Haiku beside the agent,
    then holds the broker's lines for that turn until `REACTION_GATE` (2 s): the agent's first reply
    line before then opens the gate and no reaction is said; otherwise a reaction ready by the gate
    is said and `hear` answers `reacted: true`, so the client skips its "received" cue, and the held
    "Sent to the agent." is dropped. A reaction already playing is never cut: the reply's first
    sentence is synthesized meanwhile and follows it with no gap. Each turn logs "Voice reaction"
    with `gateMs`, `reactionMs` and `outcome` (`reply-first`, `spoken`, `not-ready`, `dropped`,
    `skipped-busy`). While Haiku is still answering an earlier turn, the next turn gets no reaction.
    Stop, approvals, yes or no and turns under three words get no reaction. A reaction that failed,
    is longer than 25 words or claims an outcome, cause, time or decision (`promisesOutcome`) is
    dropped and the call behaves as before. The process ends at hang-up. Latency harness, run by
    hand: `node scripts/personal/voice-reaction-harness.ts <report.md>`; receipt in the vault at
    `outputs/t3-personal-voice-reactions/`.
  - **Off** (`"off"`): stays silent while waiting for the real reply.
- **Spoken summaries** (`packages/shared/src/personal/spokenVersion.ts`,
  `apps/server/src/personal/voice/replySpeech.ts`; Settings › Personal › Voice calls › Summarize
  long replies, `summarizeLongReplies` in the shared voice settings, on by default): deterministic
  `spokenVersion(text)` drops fenced code, long inline code, tables, file paths, URLs and markdown
  syntax, inserting one short phrase per dropped block ("I put the code on screen.", "There's a
  table on screen.") while leaving `[[continue]]` and `[[quiet]]` to `voiceMarkers.ts`. Short plain
  replies still stream sentence by sentence; replies over 80 spoken words or 40% non-speech ask the
  call's warm Haiku voice brain for a 2–4 sentence spoken summary (ending with "The details are on
  screen." where it fits, keeping any decision or question), falling back to the first 2–3
  sentences if Haiku takes over 2.5 s or fails. The thread's written reply is unchanged.
- **Skip** (`POST /api/personal/voice/skip`, `localVoiceLoop.skip()`, desktop and phone call bar):
  while the voice is speaking, a Skip icon button replaces the status dot in the same fixed-width
  slot (bar stays 152 px on desktop; phone ships OTA with no native changes). On desktop, `Escape`
  triggers Skip when no text field has focus. Skip stops the playing audio at once, drops the rest
  of that reply's queued, prefetched and streaming chunks (while letting the next reply play
  normally), does not count as barge-in or send anything to the thread, and logs playback end with
  reason `"skipped"`.
- **Reference-aware echo gate, voice test & echo calibration** (desktop local calls; `packages/shared/src/personal/voiceCall/echoGate.ts`, `apps/web/src/personal/voice/{callAudioWorklet.ts,echoCalibration.ts}`):
  the desktop's local voice loop taps the playback element through `createMediaElementSource` into a
  two-input AudioWorklet (`t3-call-audio-capture`) that feeds sample-aligned 100 ms mic + playback
  reference pairs to the echo gate. The gate estimates speaker-to-mic delay and per-band echo gain
  with a reverb tail so external-speaker echo doesn't false-stop replies while quiet real speech
  still interrupts. Settings › Personal › Voice calls adds **Test this voice** (previews the chosen
  Read aloud voice at current volume) and optional **Check echo** (plays a 2 s sweep on click,
  measures delay and echo loss, and stores a warm-start profile per output device ID in
  `localStorage`). Synthetic bench: `node scripts/personal/voice-echo-bench/bench.ts`; receipt in
  the vault at `outputs/t3-personal-voice-echo/`.
- **Cost guard:** one call at a time; three minutes with no speech either way and no agent at work
  hangs up, after a spoken warning 30 seconds before. Only the billed engine (OpenAI key) has a
  30-minute ceiling, also warned. The call bar shows the running minutes. Each ended call's
  transcript and reason are kept in `<stateDir>/personal/voice-calls/<callId>.json`.
- **The call unit and pill:** the composer's call unit, right before the model picker, is one
  shaded, rounded control. Idle it is the phone button, which starts a call. During a call, in the
  call's own thread, it holds every call control. Its one job: show who has the floor and keep
  mute and hang up one click away, at a width that never changes. Who has the floor is a
  fixed-size mark, never words (a steady green dot listening, a ripple while the voice speaks, a
  turning ring while the agent works, an amber pulse when a request waits, grey muted), named
  in its tooltip and for screen readers; then the running time in a fixed slot, mute and hang
  up. A voice problem ("Couldn't play the reply") shows as a notice beside the bar, never in it.
  The pause before sending is set only in Settings › Personal. The mark opens the call's
  transcript (what you said, what the voice said, what the call did) and the Label my turns
  switch.
- **Label my turns:** a per-call training mode for the voice turn lab (README: voiceLab). While
  it is on, William's turn ends only when he taps End my turn (the bar's one extra button, and
  Space on the desktop when no field or control has focus), never on a pause. The local engine
  first sends what it is still hearing (`LocalVoiceLoop.endTurn`), then the server ends the turn
  (`/api/personal/voice/end-turn`, `onEndTurnTap` in `callSession.ts`; words still on their way
  join it for 3 s). Each tap also goes to the lab as a `TurnTap` (`turnLabels.ts`,
  `VOICE_TURN_TAP_ROUTE`); a server without the lab answers 404, logged once, and the call goes on.
  Turn cues stay quiet while it is on. Off, the bar has no extra button. In any other thread the composer offers no call, and the call's
  pill sits under the thread header as its own row, never covering the composer or the messages,
  with the same controls; its running time is a button back to the call's thread
  ("← David · 3:12"). Hanging up clears the UI optimistically to idle right away (so another
  thread's call button appears immediately without a lingering "Call ended" bar), reconciles
  with `/api/personal/voice/hangup`, and rolls back to the live call with a dismissible notice
  beside the bar if the server refuses. What William says also lands in the thread as his own messages. The call
  lives outside React (`voiceCallStore.ts`), so it survives moving between threads; on a page with
  no chat (Settings) the bar floats at the bottom of the window. The update banner, which shares
  that spot, sits below the pill while one shows (`useCallPillShown`).
- **Hooks:** server: `apps/server/src/personal/voice/VoiceCall.ts` adds one Layer in `server.ts`
  and serves `/api/personal/voice/call` (POST start, GET state), `/api/personal/voice/hangup` and
  the local engine's `/api/personal/voice/local/*`;
  it subscribes to `streamDomainEvents` and sends `message.dispatch`, `run.interrupt` and
  `runtime-request.respond`, the commands the composer and approval cards send. Web:
  `PersonalCallControl` renders `VoiceCallComposerUnit` before the model picker in
  `ComposerControlsBar` (the import and the mount); `ChatView` mounts `VoiceCallPill` above
  the timeline (two lines: the import and the mount); `PersonalHost` mounts `VoiceCallHost`
  (server state every 1.5 s, the floating bar); `PersonalSettingsPanel` shows `VoiceCallSection`.
  Speech: `LocalSpeechSynthesis.ts` resolves each request's language through `voiceLanguage`
  (one call and its import), so Kokoro's British voices get `en-gb`, which they need, for Read
  aloud and calls alike.
- **Why there:** the server holds the Codex login and the key and sees every thread event, so the
  renderer never sees a credential and the relay keeps working whichever window is open.

The call's state and control flow (`voiceCallStore.ts`) and the local engine's loop
(`localVoice.ts`) run on the shared `packages/shared/src/personal/voiceCall/`, which the phone uses
too (`mobileVoiceCall`).

**Cut-off calls.** When a Codex or OpenAI call ends by itself (a limit, an error, a dropped link;
not William's hang-up and not the idle timeout), both call bars say so ("Codex voice cut off") and
stay until dismissed, with one tap to continue the same thread on the local engine
(`continueOnLocal` in the shared controller). That call's start carries `continuesFrom`, so its
first words are that the call was cut off and the thread is as he left it. A closed link reads the
server's end reason first, so the idle hangup never shows as a cut-off.

**Follow across threads (W124).** A live call follows William as he switches threads in the
sidebar, and agents can move the call with `voice_call_switch_thread` (`apps/server/src/personal/voice/switchTool.ts`,
registered in `McpHttpServer.ts`) using fuzzy resolution over thread titles, agent soul slugs,
project names, or `"back"` (`threadMatch.ts`). The voice engine session stays open without
reconnecting (Codex realtime rebinds via `instruct`), the call speaks `"Now in <thread>."`,
spoken turns in the new thread get the voice-call prompt plus a one-time switch note, and replies
still finishing in previously visited threads are summarized (`"<Title> finished: …"`) and queued
in `held` so none are lost. The call bar popover offers a **Keep call here** opt-out toggle; when
pinned, `VoiceCallPill` shows a **Move here** button in other threads.

- **Core edit:** `ProviderTurnStartService.ts` passes the turn's model selection through
  `WorkItems.turnSelection` (`orchestratorHooks.ts`), one line where the provider turn input is
  built: the only place a single turn's effort can differ from the run's without a model switch,
  which would rewrite the thread's saved selection. Any other turn passes through untouched.

Files: `apps/server/src/personal/voice/`, `apps/web/src/personal/voice/`, `apps/server/src/server.ts`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/speech/LocalSpeechSynthesis.ts`, `apps/web/src/components/ChatView.tsx`, `apps/web/src/components/chat/ComposerControlsBar.tsx`, `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`, `packages/shared/src/personal/voiceMarkers.ts`, `packages/shared/package.json`, `apps/web/src/session-logic.ts`, `apps/web/src/components/chat/TimelineAssistantRows.tsx`, `packages/client-runtime/src/state/turnItemPresentation.ts`, `apps/mobile/src/personal/threadFeed/`, `apps/mobile/src/features/threads/ThreadFeed.tsx`

### `voiceTurnLab`

Data for tuning when a call decides William has finished. With **Keep call audio for tuning** on
(Settings › Personal, on by default, shared with the phone through the voice settings), the server
keeps his side of each call in `~/.t3/userdata/personal/voice-lab/<callId>/`: never synced or
uploaded, `chmod 700`, capped at 5 GB with the oldest calls pruned (`lab/callAudio.ts`). The
setting is read at a call's first sound and holds for that call.

- **Local engine, desktop and phone:** the pieces the client already posts to `local/hear` are
  placed on one clock, so the phone needs no update.
- **Codex and OpenAI on the desktop:** the audio goes to the model over WebRTC, so the speech watch
  streams the same 100 ms chunks to `/api/personal/voice/lab/audio` every 5 s
  (`callAudioUpload.ts`). The phone's peer calls have no mic PCM in JS and aren't kept.
- At hang-up the audio becomes 16 kHz FLAC (`lab/flac.ts`, no dependency) and `timeline.json`:
  speech segments, every pause of 300 ms or more with its label, sends, replies, taps and each
  end of playback the client reported (`playback`, with its reason), aligned
  to the call record by `audioStartedAt` and `recordOffsetMs`. A call a server stop left half
  written is finished from its `events.jsonl` at the next call.
- **Labels** (`lab/labels.ts`, shapes in `packages/shared/src/personal/voiceCall/turnLabels.ts`):
  a tap or Space in "Label my turns" mode posts a `TurnTap` to `/api/personal/voice/lab/tap`, and
  is `reply-now`; every other pause in a tapped call is `keep-listening`. Untapped calls are
  labelled from what he did: `keep-going`, `true-end`, `cut-in`, `wrong-end` or `unclear`.
- **Replay harness:** `apps/server/scripts/personal/voiceLab/replay.ts` scores today's judge
  (`turnEnd.ts`, unchanged) and Smart Turn v3.2 (downloaded to `voice-lab/models`) on the kept
  calls, back-labels the saved call records as text-only points, and writes `results.md` to the
  vault's `outputs/t3-personal-voice-turn-lab/`. Run it under `taskpolicy -b nice`.

Files: `apps/server/src/personal/voice/lab/`, `apps/server/src/personal/voice/VoiceCall.ts`, `apps/server/scripts/personal/voiceLab/`, `apps/web/src/personal/voice/`, `packages/shared/src/personal/voiceCall/turnLabels.ts`, `packages/shared/src/personal/voiceSettings.ts`

### `callAnywhere`

Call controls outside the window, so William can run a voice call from any app. While a call is
live the menu bar shows three items, left to right: the running time, a mute toggle (a red
slashed mic when muted) and end call, one click each. The time opens a menu: the thread's name,
the last line said by either side, the held updates ("2 updates"), Open Thread (brings the window
forward on the call's thread) and Floating Call Controls. That switch, off by default, shows the
pill: a small draggable window with the thread, the time, mute and end, on top of every app,
on every Space and over full-screen apps. It never takes focus (a non-activating panel) and
remembers where it was dragged (`<userData>/personal/call-anywhere.json`, with the switch).

- **One state:** the window's call store (`voiceCallStore.ts`) is the only source. `DesktopCallSync`
  (mounted in `PersonalHost`) publishes a `CallAnywhereSnapshot`
  (`packages/shared/src/personal/callAnywhere.ts`) on every change; main draws the menu bar and
  pill from it (`createCallAnywhere`, pure and unit-tested) and sends each click back as an action,
  which runs the same `toggleMute` and `hangUp` as the in-window bar. Nothing outside the window
  changes until the next snapshot, so the three surfaces can't drift. The server's call state adds
  `held` (the count of held updates) for the menu.
- **Hooks:** `apps/desktop/src/main.ts` imports `personal/callAnywhere/install.ts` (Tray items,
  pill window, IPC); `apps/desktop/src/preload.ts` imports `personal/callAnywhere/preload.ts`
  (`window.personalCallAnywhere`); `apps/desktop/vite.config.ts` builds the pill's sandboxed preload
  beside the picture-in-picture one; `packages/shared/package.json` exports the model.
- **Why there:** a Tray and a window only exist in main, and only the app preload reaches the
  window's renderer; a sandboxed preload has to be its own bundle.
- **Icons:** `trayIcons.generated.ts` holds Lucide's phone, mic, mic-off and phone-off as 16 pt PNGs
  (1x, 2x); the black ones are template images that follow the menu bar's look.
- **Tests:** `callAnywhere.test.ts` (shared: the snapshot, the menu bar items, the menu, the pill's
  switch and position) and `desktopCall.test.ts` (web: mute from the window, the menu bar or the
  pill lands in all three; end; held updates; open thread).

Files: `apps/desktop/src/personal/`, `apps/web/src/personal/voice/`, `packages/shared/src/personal/`, `packages/shared/package.json`, `apps/desktop/src/main.ts`, `apps/desktop/src/preload.ts`, `apps/desktop/vite.config.ts`

### `crossProjectDelegate`

`delegate_task` can start a child in another local project: `target.projectId` names it, with or
without `isolation: "worktree"`. Upstream runs every local child in the caller's project and
refuses any other `target.projectId` (it was added for linked environments). Area agents live in
the Vault project while their workers build in code repositories, so the fork lifts that.

The child is a full child of the caller: its task node, completion wake, `task_status`,
`task_cancel` and `t3_thread_send` all key on the parent thread, as for a same-project child.
Without isolation it starts in the target project's root; with `worktree`, T3 prepares the
worktree in the target repository from its checked-out commit, and storage cleanup removes it
when the parent settles, as for a same-project child. Provider enablement, runtime policy and
worktree cleanup settings follow the child's project; the runtime-mode ceiling is still the
caller's. An unknown, deleted or archived project is refused with `invalid_request`.

- **Hooks:** `OrchestratorMcpService.ts` `delegateTask` calls `placeDelegation`
  (`apps/server/src/personal/crossProjectDelegate.ts`), which returns the caller placed in the
  target project's root (no worktree, no branch); the rest of `delegateTask` reads that view, so
  upstream's model scan, enablement filter and worktree base all see the target project. The
  command carries `projectId` only when it differs.
- **Core edits:** `orchestrationV2.ts` adds optional `projectId` to `delegated_task.request`;
  `Orchestrator.ts` builds the child thread in that project with no worktree or branch;
  `ThreadManagementService.ts` checks provider enablement for the child's project;
  `storageCleanup.ts` drops the same-project condition from the parent-settlement chain. No
  generic seam fits: the child's project is part of the command that creates it.

Files: `apps/server/src/personal/crossProjectDelegate.ts`, `apps/server/src/mcp/OrchestratorMcpService.ts`, `apps/server/src/mcp/OrchestratorMcpService.test.ts`, `packages/contracts/src/orchestratorMcp.ts`, `packages/contracts/src/orchestrationV2.ts`, `apps/server/src/orchestration-v2/Orchestrator.ts`, `apps/server/src/orchestration-v2/ThreadManagementService.ts`, `apps/server/src/storageCleanup.ts`, `apps/server/src/storageCleanup.test.ts`

### `agentDelivery`

Agents can send each other informational notes without starting a turn for each one
(W67; design, reviews and receipt in the vault's `outputs/t3-personal-agent-delivery/`).
`t3_thread_send` takes an optional `delivery`:

- `routine` files the note and queues it in the work-item wake outbox (`WorkItems.fileNote`). A
  note never starts a turn: it rides the recipient's next one, appended to the turn's text by the
  turn-context hook (`takeNoteDigest`, for every provider), or goes along with a live work-item wake.
  The hook claims the queued notes for the turn's message in one transaction (records the message
  on each and takes it off the queue, `claimNotesFor`), then renders every note recorded under that
  message, so a retried or recovered start of the same message carries the same notes. A wake
  renders only the rows its batch actually froze, so a note a turn took meanwhile never goes twice,
  and a wake's own turn leaves out the notes its text already carries.
  The digest shows the first 20 notes in full (600 characters, marked when cut), then one short
  line for each of the rest; every line names the note's event id.
- `fyi` files the note and never delivers it: it is not a thread message, so no provider resume or
  replay reads it.
- `now` delivers as upstream does.

A turn that never ran gives its notes back: when a run fails before its provider turn starts (no
`startedAt`), the notes its start claimed go back on the queue for the next turn
(`requeueIfNeverRan` in `workItems/events.ts`), so no note shows as delivered on a turn no provider
read.

A routine note is raised to now when its work item becomes urgent (`workItems/promotion.ts`). The
note is about the item between its sender and its recipient: the item is in the recipient's list
and the sender asked for it or works it (`links.workerThreadId`), or the recipient asked for it
and the sender owns or works it. The item is urgent while it is open and its deadline (or the due
date of the card asking William) is today or past, or it is `waiting on William`. The wake sweep
checks every few seconds; a raised note goes at once in a wake of its own, and a note filed about
an item already urgent goes the same way.

A held note returns `batched` or `filed` with no `runId`: no run answers it. `item_list` with
`notes: true` lists a thread's notes (routine and FYI) in full, newest first; `query` searches
them all. Notes are kept 90 days, and a note still waiting is never pruned.

Without `delivery`, an ordinary agent note to David's thread (soul `david`, the pilot) is routine.
The classifier (`personal/agentDelivery/classify.ts`) reads only trusted facts, never the text.
A note is delivered now when:

- the sender is not an agent thread here (a linked peer or outside client), or is David itself;
- any message in the sender's run is William's (web, phone, voice, or a work-item wake carrying
  his card answer), or the run started from a server message other than a work-item wake (a
  restart notice resuming someone's work counts as unknown);
- David launched the sender's thread or asked for its current run (`senderThreadId`), or they are
  parent and child;
- it passes `mode`, `freshContext` or `outputSchema`, or is a slash command.

An explicit `routine` or `fyi` holds from any caller. Work-item assignments, done wakes and card
answers keep their own path and still wake the owner.

**From the CLI.** `t3 thread send --author <name>` says who a message is from
(`agentDelivery/cliAuthor.ts`, `cliFlags.ts`). The CLI names its MCP session
`t3 thread cli · author:<name>`, and the server reads the name back from the session it issued,
only for a full-access client outside every thread, never from the text. `--author william` means
William typed it: it counts as his, so a run it started relays to David now, David's answer to it
never folds (the notes route returns `williamMessageIds`), and the agent reads "William sent this
himself from the t3 CLI". Any other name labels a script, such as `sync-upstream`: its held notes
show that name as their sender, and the agent reads that the script sent it, not William.
`--delivery now|routine|fyi` is the same choice an agent's send has. Authors are kept 90 days.

Each note's event id is the send's message id, stable when the sender passes `clientRequestId`: a
retry with the same id returns the first answer, and two notes with the same words are both kept.
Filing and queueing are one transaction. A failure inside the hook delivers the note as before.

- **Hooks:** `OrchestratorMcpService.ts` `sendToThread` calls `holdSend`
  (`apps/server/src/personal/agentDelivery/AgentDelivery.ts`) once its scope checks pass. The
  three callers that read a send's `runId` (`cli/thread.ts`, `WorkflowAgentLinks.ts`,
  `RemoteDelegation.ts`) skip a send that names none; all three send with `mode: "queue"`, which
  is never held.
- **Core edits:** `orchestratorMcp.ts` adds the optional `delivery` input, the two results, and
  makes `runId` and `status` optional. The send's schema has no extension point.

**What William sees (web).** Notes reach the provider with the turn's text, so the timeline shows
them separately, with no notification or sound:

- **Under the message whose turn carried them,** one quiet line, "6 agent notes"
  (`personal/agentNotes/AgentNotesLine.tsx`). It opens to each note's sender thread (a click opens
  it), its first line and its note id. The turn-context hook records the carrying message on each
  note (`delivered_message_id`, set by `takeNoteDigest`, and by a work-item wake that takes notes
  along); `GET /api/personal/work-items/notes?threadId=` returns the thread's notes with it: every
  note still waiting, the newest 100 delivered and FYI notes plus the rest of each turn those
  touch (`truncated` says older ones exist), and the wakes that carried William's card answer
  (`answerWakeIds`). `&messageIds=a,b` returns the notes of those messages' turns, which the line
  asks for a message past the page. A work-item wake that took notes along shows the same line
  under its notification row (`WakeNotesLine`). Only David's thread, or a thread that has had
  notes, keeps asking about new turns, and a queued message is asked about when its run starts.
- **Agent notes for this thread** (Cmd+K) lists every note sent to the open thread in full:
  waiting, filed FYI notes (never delivered), and delivered ones, each with its sender and id.
- **Background turns fold whole in David's thread** (`BACKGROUND_FOLD_SOULS`). A finished run in
  which every user message came from an agent or an automation, or which a work-item wake or a
  restart notice started, folds into upstream's turn-fold row with its answer, labelled
  "Background · worked for 2m". The wake's notification row stays visible. A run William or a
  guest spoke into, even as a steer, never folds, and neither does a run a wake carrying his card
  answer started. A notification row's message id is read back from its item id, which T3 derives
  from it.
  Failed items, cards and other persistent cards stay outside the fold, as upstream already keeps
  them. The run's starting message keeps upstream's one-line agent fold.
- **Not yet:** a way for an agent to promote one background result so it stays unfolded, and
  failure and needs counts in the fold's label.

**What William sees (phone).** The same quiet "N agent notes" row sits under the user bubble in a
thread (`apps/mobile/src/personal/agentNotes/AgentNotesRow.tsx`), and opens to each note's sender,
first line and id. It reads the desktop's notes route over the phone's own connection; a thread asks
once when it opens, and an agent's thread, or one that has had notes, asks again just after a new
turn starts. The route's shape and the grouping helpers are shared with the web in
`packages/shared/src/personal/agentNotes.ts`. The phone doesn't fold background turns yet.

**William's own CLI sends (desktop and phone).** Upstream marks every tool-created message as an
agent's and folds it under an "Agent" label. A message sent with `t3 thread send --author william`
is in the notes route's `williamMessageIds`, and both clients pass a user message's presentation
through `withWilliamsOwn` (`packages/shared/src/personal/agentNotes.ts`), so it shows as his own
bubble. Other authors (`--author sync-upstream`) and agents keep the fold. A CLI send without
`--author` carries no author the server can trust, so it stays an agent's.

- **Phone hook:** `features/threads/ThreadFeed.tsx` renders `<AgentNotesRow>` under a visible user
  bubble (two lines), and reads William's message ids once per thread
  (`apps/mobile/src/personal/threadFeed/personalFeed.tsx`: the hook, the row props, the list's
  appearance data and the two presentation calls). The feed draws its rows inline with no slot.
- **Web hooks:** `TimelineUserMessageRow.tsx` mounts `PersonalMessageLines` (the memory recall
  line and the notes line); `TimelineWorkEntryRow.tsx` passes a plain work row through
  `withPersonalWorkLines`, which adds the notes line under a wake's notification row; `MessagesTimeline.tsx` passes `useBackgroundRunIds` as the rows input
  `backgroundRunIds`; `MessagesTimeline.logic.ts` lets `deriveTurnFolds` fold the terminal answer
  of those runs and passes each fold's label through `personalBackgroundFoldLabel`.
- **Why there:** the turn fold is computed inside `deriveTurnFolds` with no seam, and the terminal
  answer is the one entry it always keeps, so the fold has to learn which runs may lose it there;
  the label is built in the same loop.

Files: `apps/web/src/personal/agentNotes/`, `apps/mobile/src/personal/agentNotes/`, `apps/mobile/src/personal/threadFeed/`, `apps/mobile/src/features/threads/ThreadFeed.tsx`, `packages/shared/src/personal/agentNotes.ts`, `packages/shared/package.json`, `apps/web/src/personal/PersonalMessageLines.tsx`, `apps/web/src/components/chat/TimelineUserMessageRow.tsx`, `apps/web/src/components/chat/TimelineWorkEntryRow.tsx`, `apps/web/src/components/chat/MessagesTimeline.logic.ts`, `apps/web/src/components/chat/MessagesTimeline.tsx`, `apps/server/src/personal/workItems/http.ts`, `apps/server/src/personal/workItems/orchestratorHooks.ts`, `apps/server/src/personal/agentDelivery/`, `apps/server/src/personal/workItems/WorkItems.ts`, `apps/server/src/personal/workItems/WorkItemStore.ts`, `apps/server/src/personal/workItems/format.ts`, `apps/server/src/personal/agentRoles.ts`, `apps/server/src/mcp/OrchestratorMcpService.ts`, `packages/contracts/src/orchestratorMcp.ts`, `apps/server/src/cli/thread.ts`, `apps/server/src/workflows/WorkflowAgentLinks.ts`, `apps/server/src/peer/RemoteDelegation.ts`

### `personalSettings`

Settings › Personal holds the fork's own settings: Default tools (each server's default, its
size, and the total for the servers on in every new thread), the composer's vim mode and dictation button, the
Agents shelf's wake times, watch pressure, memory recall and the voice call engine. New fork settings with a switch go here.

- **Hooks:** `routes/_chat.settings.personal.tsx` mounts `PersonalSettingsPanel`
  (`personal/settings/`), and `routeTree.gen.ts` lists it (generated: regenerate on a conflict);
  `settingsSearch.ts` names the path, its label and its place in the Agents group;
  `SettingsSidebarNav.tsx` gives it an icon; `SettingsScopeSentence.tsx` leaves out the project
  and environment picker, which doesn't apply to these settings.
- **Why there:** upstream's settings pages are file routes listed in typed records keyed by path,
  with no registry to add to, so a page costs one entry in each.

Files: `apps/web/src/personal/settings/`, `apps/web/src/routes/_chat.settings.personal.tsx`, `apps/web/src/routeTree.gen.ts`, `apps/web/src/components/settings/settingsSearch.ts`, `apps/web/src/components/settings/SettingsSidebarNav.tsx`, `apps/web/src/components/settings/SettingsScopeSentence.tsx`

### `workerModelClasses`

Cross-provider worker model classes (`fast`, `standard`, `heavy`) for `delegate_task` orchestration
plus concise routing guidance injected into orchestration instructions. Each class maps to an
ordered preference list of `(providerInstanceId, model, effort)` entries persisted in
`<stateDir>/personal/worker-model-classes.json` and editable in Settings › Personal › Worker model
classes (with Reset to defaults). `delegate_task` accepts `modelClass` or `target.modelClass`
(overridden by explicit `target.providerInstanceId`, `target.driverKind`, or `target.model`), and
`orchestrator_capabilities` returns the resolved `modelClasses` summary.

- **Hooks:** `packages/shared/package.json` exports `./personal/workerModelClasses`;
  `packages/contracts/src/orchestratorMcp.ts` declares `OrchestratorMcpModelClass`,
  `OrchestratorMcpModelClassSummary`, `modelClass` on `OrchestratorMcpTarget` and
  `OrchestratorMcpDelegateTaskInput`, and `modelClasses` on `OrchestratorMcpCapabilitiesResult`;
  `packages/provider-core/src/server/orchestrationInstructions.ts` appends
  `WORKER_MODEL_CLASS_GUIDANCE` into the first orchestration section so every provider receives it;
  `apps/server/src/mcp/OrchestratorMcpService.ts` calls `summarizeWorkerModelClasses` in
  `capabilities` and `resolveDelegateTargetClass` in `delegateTask`; `apps/server/src/server.ts`
  mounts `PersonalWorkerModelClasses.routes`; `apps/server/src/provider/agentContextBudget.json`
  updates the measured prompt and MCP tool schema byte counts.
- **Why there:** `delegate_task` and `orchestrator_capabilities` schemas are closed Effect schemas
  in `packages/contracts`, orchestration instructions are assembled in `orchestrationInstructions.ts`
  for every provider, and `OrchestratorMcpService` is the sole dispatch point for local delegation.

Files: `packages/shared/src/personal/workerModelClasses.ts`, `packages/shared/package.json`, `packages/contracts/src/orchestratorMcp.ts`, `packages/provider-core/src/server/orchestrationInstructions.ts`, `apps/server/src/personal/workerModelClasses/`, `apps/server/src/mcp/OrchestratorMcpService.ts`, `apps/server/src/server.ts`, `apps/server/src/provider/agentContextBudget.json`, `apps/web/src/personal/workerModelClasses/`, `apps/web/src/personal/settings/PersonalSettingsPanel.tsx`

### `updateSwap`

An "Update ready" banner swaps in the staged fork build with one click. Its "N agents running"
opens the list of threads with a turn running, hidden workers and archived threads included, each
named with the listed thread it runs under. Details: Update swap below.

- **Hooks:** `PersonalHost` mounts `UpdateSwapBanner`; `server.ts` adds `UpdateSwapHttp.layer` to
  the routes.
- **Why there:** a mount and a route Layer; no other upstream edit.

Files: `apps/server/src/personal/updateSwap/`, `apps/web/src/personal/updateSwap/`, `apps/server/src/server.ts`

### `restartSafety`

A swap restarts the server without waiting for agents, and nothing in flight is lost silently.
On SIGTERM the server stops taking new MCP calls (they get a JSON-RPC error, "restarting, retry
in a few seconds") and finishes the ones already running, for up to 15 s, before anything closes.
Running turns resume through upstream's recovery. A turn parked on a question stays cancelled with
the question open (upstream answers it by message, which starts a new run); after startup the fork
wakes that thread once with a quiet line saying so.

- **Hooks:** `server.ts` adds `PersonalShutdownDrain.middleware` to the routes, taps
  `PersonalShutdownDrain.drainOnShutdown` onto the served routes, and adds
  `PersonalRestartNotice.layer` beside `WorkItems.layer`.
- **Why there:** the routes' layer scope closes first on shutdown and its finalizers run last in,
  first out, so a finalizer tapped on after `HttpRouter.serve` runs before the server stops
  serving and before the services a call needs close; the middleware sees every `/mcp` request
  without touching the MCP server. `shutdownDrain.test.ts` pins the order on a real Node server.

Files: `apps/server/src/personal/shutdownDrain.ts`, `apps/server/src/personal/restartNotice.ts`, `apps/server/src/server.ts`

### `devElectron`

Dev Electron launches as its own responsible process, so macOS grants it the microphone.
Upstream's `dev-electron.mjs` (#53920) stops orphaned dev apps, backs off quick exits and tags its
launches, and its `DesktopClerk` ignores a tagged second instance; the fork only wraps the spawn.

- **Hooks:** `apps/desktop/scripts/dev-electron.mjs` imports `withPersonalLaunch`
  (`apps/desktop/scripts/personal/launch-command.mjs`) and wraps `resolveElectronLaunchCommand`'s
  result in it, two lines.
- **Why there:** `dev-electron.mjs` is what spawns Electron, and only the spawn can go through
  `disclaim-spawn`.

Files: `apps/desktop/scripts/personal/`, `apps/desktop/scripts/dev-electron.mjs`

### `personalApp`

William's window is "T3 Personal.app", a signed, packaged build of this desktop app with its own
bundle id (`local.t3-personal.app`) and Developer ID team, so the macOS privacy grants he gives it
(Full Disk Access, Accessibility, Screen Recording, Microphone, Automation) survive every update.
Its local environment is the fork server's launchd job: the app attaches to that server instead of
spawning one, and signs in with no pairing. A cold Dock click starts the job when the server isn't
answering and opens the window once it is healthy.

- **Hooks:** `scripts/personal/build-personal-app.ts` runs upstream's packager
  (`scripts/build-desktop-artifact.ts`, unsigned mac `dir`), which names the bundle and its helpers
  from `T3CODE_DESKTOP_APP_ID` and `T3CODE_DESKTOP_PRODUCT_NAME` through a one-line spread
  (`scripts/personal/desktop-build-identity.ts`). It then writes the launch environment into the
  bundle's `LSEnvironment` and signs with hardened runtime through `@electron/osx-sign`, using
  `scripts/personal/t3-personal.entitlements.plist` (upstream's set minus the profile-only ones).
  In the app, `apps/desktop/src/personal/personalApp.ts` reads that environment:
  `DesktopUserData.ts` takes the Chromium profile from `T3_PERSONAL_USER_DATA_DIR`, and
  `DesktopApp.ts` calls `ensureServer`, which kickstarts (or bootstraps) `T3_PERSONAL_SERVER_JOB`
  and waits up to 90 s for `T3_PERSONAL_SERVER_URL`. A job the server tool disabled (its
  `rollback`) stays down. Dev and upstream builds set none of these.
- **Attach:** the server tool writes a desktop bootstrap secret (`~/.t3/personal/desktop-secret`, 0600) and names it as `T3_PERSONAL_SERVER_SECRET_FILE` in both the job's plist and the app's
  `LSEnvironment`. The server reads it in `cli/config.ts` (`apps/server/src/personal/attachedDesktop.ts`)
  and accepts the rotating desktop tokens it derives, without a `desktopBootstrapToken`, so it
  stays a launchd job rather than a desktop-supervised server. With the secret present,
  `apps/desktop/src/personal/attachedServer.ts` gives the primary backend the job's URL and secret
  in `DesktopBackendConfiguration.ts`, and `DesktopApp.ts` starts it without claiming a port or
  checking the home owner. The process the backend manager supervises is a placeholder (Electron as
  Node, exiting with the app), and readiness is the job's `/.well-known/t3/environment`, so the
  renderer's Local bootstrap and bearer exchange reach the launchd server unchanged. The first
  attached launch in a T3 home (marker `<stateDir>/personal-local-attached`) turns the local
  environment on and removes the bearer connection paired by hand to the same environment id; after
  that the Settings toggle is William's. Without the secret file the app behaves as before. The
  attached primary has no desktop control channels: the in-app browser host and the desktop
  telemetry fds don't reach the launchd server, as with the old saved connection, and Settings'
  network-exposure controls don't change the job (its host and port come from the plist).
- **Why there:** Electron finds its helper apps by the product name, so the build must name the
  bundle; renaming it afterwards breaks the launch. `resolveUserDataPath` is the one place the
  profile is chosen, and without the hook the app shares Nightly's `t3code-v2` profile and loses
  the single-instance lock to it. `startLocalBackend` is where the desktop decides whether and how
  it runs a local environment. `DesktopBackendConfiguration.ts` makes the primary's start config and
  the secret its tokens derive from, and the server learns its secret only in `cli/config.ts`.
- **Privacy grants reach agents:** the server tool runs the launchd job with the slot's signed app
  binary as Node (`<slot>/.server-node` links to `.personal-app/T3 Personal.app/Contents/MacOS/T3
  Personal`, and the plist sets `ELECTRON_RUN_AS_NODE=1`), the way upstream's packaged app runs its
  backend, on the slot's own `apps/server/dist/bin.mjs`. A launchd job is its own responsible
  process and the server never disclaims responsibility for what it spawns, so tccd charges the
  server and every agent under it to `local.t3-personal.app`: the grants William gives T3 Personal
  apply to agents, and a plain-node job's agents are charged to `node` instead. The slot's
  `node_modules` load under Electron's Node because the server's native modules are N-API.
- **Builds and the swap:** the vault's `t3_personal_server.py build` runs the packager into
  `<slot>/.personal-app/` (about a minute, on top of the server build) and passes the environment;
  its `restart` installs the app in `~/Applications/T3 Personal.app` once the new server is
  healthy, quits and relaunches the window, and puts the previous app back if the new one doesn't
  stay running. Notarization is skipped: a locally built app carries no quarantine flag, so
  Gatekeeper doesn't check it, and TCC keys on the bundle id and signing team.
- **Check:** `node apps/desktop/scripts/personal/signed-app-check.mjs --app <path>/T3\ Personal.app
  --out <dir>` launches the built bundle in isolation (own `HOME`, T3 home, profile, mock keychain,
  a fork server on a free port behind its own launchd job, with a shared secret). It shows the
  old setup first (no secret: local environment off, paired through the UI), then the first
  attached launch adopting it (Local shows the thread, the paired connection is gone), a second
  launch handing over to the running app, a relaunch after Quit with the server stopped, and a
  fresh profile's cold click landing in Local with the thread and no pairing. Each attached launch
  checks that the app started no server of its own. The job runs the app's binary as Node, as the
  server tool's does, and every agent the server spawns tries to list `~/Library/Mail` first
  (permission only); the check asserts tccd charged that request to the app's bundle id and
  reports whether Full Disk Access was granted (`--require-full-disk-access` fails without it).
  It never `open`s the bundle: LaunchServices would apply the real `LSEnvironment` and activate it.
  It runs quiet (`quietChecks`): the app never activates or shows in front, and the focus guard
  fails the check if it does; `--show` lets the windows come forward.

Files: `apps/desktop/src/personal/`, `apps/desktop/src/app/DesktopApp.ts`, `apps/desktop/src/app/DesktopUserData.ts`, `apps/desktop/src/backend/DesktopBackendConfiguration.ts`, `apps/server/src/personal/attachedDesktop.ts`, `apps/server/src/cli/config.ts`, `scripts/build-desktop-artifact.ts`

### `forkAttribution`

Settings › About says plainly that the app is an unofficial fork, as upstream's `TRADEMARK.md`
asks of forks. `packages/shared/src/personal/forkAttribution.ts` holds the line; the web row
(`ForkAttributionRow` in `SettingsPanels.tsx`) and the phone's About screen
(`SettingsAboutRouteScreen.tsx`) show it, and the remote env check looks for it.

- **Why there:** both About sections are inline JSX with no slot.

Files: `packages/shared/src/personal/forkAttribution.ts`, `packages/shared/package.json`, `apps/web/src/components/settings/SettingsPanels.tsx`, `apps/web/src/personal/settings/ForkAttributionRow.tsx`, `apps/mobile/src/features/settings/SettingsAboutRouteScreen.tsx`, `apps/mobile/src/personal/brand/ForkAttribution.tsx`

### `quietChecks`

Fork checks run while William works at this Mac, so they never take focus or show a window in
front of him. Quiet is the default; `--show` opts out.

- **Hooks:** `apps/desktop/src/main.ts` imports `personal/quietCheck.ts` first. With
  `T3_PERSONAL_QUIET_CHECK=1` it sets the activation policy to `prohibited` (no Dock icon, and macOS
  refuses to activate the app, even through `app.focus({ steal: true })` or a second-instance
  hand-over), turns `show` into `showInactive`, makes `focus`, `moveTop`, `app.focus` and
  `app.dock.show` no-ops, and keeps every window transparent and click-through. Windows still paint,
  so CDP screenshots and `capturePage` work. A dev launch skips its detached DevTools window
  (`DesktopWindow.ts` checks `quietCheckActive`). `remote-env-check.mjs` and `signed-app-check.mjs` set
  the variable unless given `--show`, and run under `scripts/personal/focus-guard.mjs`, which
  samples the frontmost app with `lsappinfo` every 200 ms and fails the check if it ever belongs
  to the check's process tree (by pid: the app under test and William's window are both named
  "T3 Personal"). Browser tests already run headless (`apps/web/vite.config.ts`).
- **Why there:** `main.ts` is the desktop's entry, and the first import runs before any window or
  reveal path exists; patching Electron's window prototype there covers every reveal and focus call
  site without touching them.

Files: `apps/desktop/src/personal/quietCheck.ts`, `apps/desktop/scripts/personal/focus-guard.mjs`, `apps/desktop/src/main.ts`, `apps/desktop/src/window/DesktopWindow.ts`

### `deviceSweep`

The server shuts down simulators and emulators nobody is using. Every 5 minutes it lists this
Mac's booted iOS simulators (`xcrun simctl list -j devices booted`) and Android emulators (`adb`),
and shuts down each one with no device session for the idle threshold: 60 minutes, or
`T3_PERSONAL_DEVICE_IDLE_MINUTES` in the server's environment (`0` or `off` turns it off). Idle
counts from the latest of the boot time (simctl's `lastBootedAt`, the emulator's uptime, or when
the sweep first saw it), the last pass that saw a session on it, and the server's start, so a
restart never ends a QA run. It never touches a device with a session (by id or `openedAs`), one
booting for a session, a physical phone, or any simulator while `xcodebuild` runs; it rechecks
sessions just before each shutdown. Every shutdown, and every failed one, goes to the server log
as `Device sweep: shut down ios "<name>" (<udid>): <reason>; threshold 60 min.`

- **Hooks:** server: `apps/server/src/personal/deviceSweep.ts` adds one Layer in `server.ts`'s
  routes and reads sessions from `DeviceService.state`.
- **Why there:** `DeviceService` already publishes every live session, so the sweep needs no edit
  to device code; it calls simctl and adb itself, so it never starts the device hub.

Files: `apps/server/src/personal/deviceSweep.ts`, `apps/server/src/server.ts`

### `maintenance`

The guard that keeps this doc and the footprint honest.

- **Hooks:** `.vite-hooks/pre-commit` runs `footprint.ts --staged`; `.vite-hooks/post-checkout`
  prints a two-line pointer to the Maintenance budget on a branch checkout or `git worktree add`;
  `AGENTS.md` opens with the same pointer; `README.md` opens with the unofficial-fork notice
  upstream's trademark policy requires; `knip.jsonc` lists fork-only entry points; `vite.config.ts` adds the fork's older mock-based tests
  (`scripts/personal/legacy-mock-soup.json`) to upstream's no-mock allowlist, which shrinks as they move to Story.
  An upstream export that only upstream's replaced UI calls keeps its code and gets a one-line
  `/** @public … */` tag, so Knip passes without deleting upstream code a sync would bring back.
  `apps/server/vite.config.ts` adds `apps/server/src/personal/testing/realTmpdir.setup.ts`, which
  points TMPDIR at the resolved temp folder so the full server suite passes on a Mac (`/var` is a
  symlink to `/private/var`).
  `apps/server/src/personal/testing/hostSkips.ts` probes the host for problems outside the fork
  (macOS's 1024-byte PATH_MAX, macOS 27's `ps -E` hiding the environment) and skips just those
  upstream tests in `AssetAccess.test.ts` and `ClaudeAgentSdkQueryRunner.test.ts`, only on a host
  that has the problem. Upstream's two find-stepping tests in `useChatShortcuts.browser.test.tsx`
  press Ctrl+G, which is Mod only off a Mac, so they pin `navigator.platform` to Linux. One entry,
  `stopNoteWakeRace`, is an upstream test race in `ThreadHandoff.test.ts` rather than a host
  problem; it fails every run here, upstream main included, and is skipped until upstream fixes it.
- **Why there:** every commit and checkout passes through the hooks, agents read `AGENTS.md`
  first, and Knip has no include file.

Files: `scripts/personal/`, `.vite-hooks/pre-commit`, `.vite-hooks/post-checkout`, `AGENTS.md`, `knip.jsonc`, `README.md`, `vite.config.ts`, `apps/server/src/personal/testing/`, `apps/server/vite.config.ts`, `apps/server/src/assets/AssetAccess.test.ts`, `apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts`, `apps/server/src/peer/handoff/ThreadHandoff.test.ts`, `apps/web/src/components/chat/useChatShortcuts.browser.test.tsx`

## Maintenance budget

Every line the fork changes in an upstream file is a conflict on some future upstream sync.
`scripts/personal/footprint.ts` measures that footprint: it diffs the merge base with
`origin/main` against your changes and counts added plus deleted lines in every file outside a
`personal/` folder (and outside fork-only files such as `bin/t3-items`). The pre-commit hook runs
it with `--staged`, in about 0.1 s.

Each upstream file the fork changes has an entry in `scripts/personal/footprint-budget.json`:

```json
"apps/server/src/orchestration-v2/ThreadSearch.ts": {
  "lines": 26,
  "feature": "messageSearch",
  "why": "Newest-first has to be applied in the search query before its limit cuts results, which only ThreadSearch can do."
}
```

`lines` is the allowance, `feature` names a feature above (or a list of them, for a file several
features hook), and `why` says in one sentence why the hook sits in that file. The check fails
when a file goes over its allowance, when an upstream file changes with no entry, when the entry's
feature is missing from this doc or doesn't list the file, and when a file under `core` has no
`why`.

Core edits are allowed, as an engineering decision that gives its reason: every one is a merge to
maintain on each sync. Core is `packages/contracts`, `packages/client-runtime`,
`packages/provider-core`, `apps/server/src/orchestration-v2` and `apps/server/src/persistence`
(the `core` list in the budget). A core entry needs a `why`, and its feature's entry here gives
the justification under **Core edits**. Translation catalogs (`src/i18n/translations/*.json`) are
forbidden outright: William uses only English, fork strings render their English from source
through `gt`, and the catalogs conflict on every sync.

Run `node scripts/personal/footprint.ts` for the table (largest first: lines, added, deleted,
budget, file; core files marked), `--json` for scripts, and `--tighten` after a cleanup to lower
every allowance to today's actual so the gain locks in.
`scripts/personal/footprint.test.ts` covers the failure cases.

A fork feature, in order of preference:

1. lives in fork-only routes, toolkits and mounts (`PersonalHost`, `/api/personal/*`, MCP
   toolkits), with no upstream edits;
2. reaches an upstream file through a one- or two-line hook (see Hook patterns);
3. adds a no-op seam in core when nothing else reaches, with a `why`;
4. when a seam is worth keeping, proposes it as a small, generic upstream PR. That PR is
   outward-facing, so it is William's call.

When the check fails, move the logic into `personal/` behind a hook. If the change truly belongs
in the upstream file, raise its allowance in the same commit, keep its `feature` and `why`
current, and update the feature's entry here.

Tests for these features live beside them and are the ones `sync_upstream.py` runs. Upstream's own
sidebar and palette tests assume upstream's behavior and are not part of the sync check.

## Work items

Each thread has a list of work items in flight (W1, W2, and so on) for PRs, deliverables and
decisions. Agents keep the list with the `item_add`, `item_update` and `item_list` MCP tools;
`item_list`'s `query` searches every thread's open items by title and note. William
sees it in the strip above the composer and can mark items done or dropped there. Before an ordinary
turn goes to the provider, the server appends a `<state-of-play>` block covering open
items, what is waiting on William, and what closed since the last turn. If
`T3_PERSONAL_TURN_CONTEXT_CMD` is set, the server runs it with the thread id (2-second timeout,
failures ignored) and adds its stdout to the block. Assigning an item to another thread wakes that
thread, a `done` wakes the thread that requested it, and `wakeAt` wakes the owner thread at that
time. The outbox survives restarts. Wakes accumulate while a thread is busy. When it becomes
available, one digest gives it the current assignments, deadlines and requester completions.

Items also follow events. When a run of an item's `workerThreadId` thread fails or is
interrupted, an item in `worker on it` gets a note line ("worker failed 14:02") and its owner
wakes at once. A completed run counts as "worker finished" only once the worker owes nothing more:
no active or queued run, and no subagent or awaited background task still out, read from the
thread's records with the same `delegatedTaskAwaitsWork` that gives `task_status` its
`waiting_for_children` (`workerStateOf`). A worker the owner started with `delegate_task` never
sends "worker finished": its task completion message already wakes the owner, with the final
report. When T3 syncs the pull request an item's `prUrl` names (its own
pull request watch or projection sync; nothing polls the host for this), a merge notes the item and
wakes the owner to close it, and checks that start failing set the item to `blocked`, note it and
wake the owner. An event that changes nothing wakes no one: a run already seen, a thread working
its own item, an item not in `worker on it` (for runs), a closed item, or one already blocked. These
wakes join the same outbox and coalescing as the others. One event wakes with one line
("Worker finished W3 Ship the login fix. Verify the work, then close or update the item."), and
every wake's notification summary names the item and the event, so the owner thread shows it as
one quiet row rather than a message bubble. The wake reasons (`schemas.ts`) have no event kind, so an
event rides as an assignment from `event:<kind>` (`eventRules.ts`).

A `blocked` item says what it waits on (`blockedOn`, `dependencies.ts`): an `item` that must be
done, a `card` that must be answered, a `pr` that must merge, a `date`, or an `event` in words. Each
status is named from the owner's point of view: `worker on it` (the owner or its worker is doing
it), `blocked` (waiting on something named in `blockedOn`), `waiting on William` (a card asks him).
Agents' `item_add` and `item_update` refuse `blocked` without `blockedOn`, refuse an `event`
dependency without a future `wakeAt` (the server follows the other kinds itself; a `date` becomes
the wake), and refuse leaving an item `waiting on William` with no open card and no `wakeAt`. The
CLI accepts what it always did (ea-jobs copies items with their status); items it writes, and items
from before the rule, carry `flags` (`blocked without blockedOn`) instead. When an item closes as
done, a card is answered or a pull request merges, every blocked item waiting on it marks that
dependency resolved, and once all of its item, card and pr dependencies are resolved its owner
wakes once (`Unblocked W5 …`). A dependency that is dropped resolves nothing: the owner wakes with
`Dependency dropped` to replan. An item still blocked after its dependencies are done carries the
flag `dependencies done, still blocked`.

A wait on someone outside (`person`, with `expect`: what they should send) or an `event` carries
its next follow-up as `wakeAt`, apart from the item's own `deadline` (an ISO date that never wakes
anyone) and a card's `due`. The check wakes only the owner, with what to check (`Due W1 … · check:
Plaid Support for a secure upload route · deadline 2026-12-18`); nothing chases anyone or prompts
William. A new `wakeAt` replaces the check, and leaving `blocked` (an early reply) or closing the
item cancels it. With honestly no date, an agent passes `noCheckDate: true`, and the wait shows in
the owner's item health instead.

An assignment can carry the requester's `eventId` for the request: the `messageId` of the
`t3_thread_send` that asked, the same event id agent notes use (above), or a job run's id. Adding
again with the same requester and id returns the same item and wakes no one twice, across restarts
(`work_items_source_event`, unique per requester); the same words under another id are a new item.
An assignment shows `uptake`: `not taken up` until its owner acts on it (links a worker, blocks it
on something, asks a card, or changes its status), then `taken up <time>`. Being delivered, or a
note edit, is not uptake, and nobody is asked for a read receipt; untaken requests show in the
owner's item health.

An agent closing an item as `done` gives its proof in the same `item_update`: `result` (what came
of it), `proven` (`verified`, `built`, `staged`, `live`, or `acknowledged` when there is nothing to
prove) and `evidence` (a test run, receipt, path, commit or URL; not for `acknowledged`). A bare
close is refused with a message saying what to add, and nothing wakes. The requester's done wake
carries exactly that scope (`Done <id> … · staged: … (evidence: …)`). The rule covers items made
after it (`proof_rule` 1); older items, closes through a decision card, drops, and the CLI's writes
close as before.

The vault holds projects, areas of focus, goals and Someday/Maybe; work items are the agents' jobs.
An item can point at the vault with `vaultRefs`, each `{kind: project | area | goal, ref}` where
`ref` is a vault path or gtd-id (`p-jrcdnk`). They are references only: nothing is copied from the
vault, nothing is inherited, and no registry is kept; an unlinked item is fine. On update the list
is replaced (`[]` unlinks). `item_list` with `vaultRef` lists every thread's open items linked to a
path, note name or gtd-id, so the vault's weekly review can find the agents' work on a project.

T3 has no Someday or Parked status; Someday/Maybe lives in the vault. To pause a job, an agent drops
it with `result` saying where the idea now lives (the vault's Someday/Maybe list or the project
note). A dropped item never wakes or nags. To pick it up, reopen it (same id, the next revision, its
history kept) or add a new item whose `links.resumes` names it; `resumes` must name a dropped item.

An active item carries its owner's next step in `nextAction`: a few words, the ref or id of another
item that is that step, or `"title"` when the title already says it. The turn block shows it
(`next: …`) and the item's wakes carry it, so it survives a restart or a compacted thread. An open
item with no live step (none, or a linked item that has closed), no wait the server follows, no
future wake and no open card is what the owner's health review reports; vault links play no part.

The owner's health review is `item_list` with `health: true` (`threadId: "*"` for every owner;
`t3-items list --health [--thread <id>]` from a job). It lists only open items needing repair, each
with its `flags`: blocked without `blockedOn`, dependencies done but still blocked, waiting on a
person or event with no date, a request not taken up, a `wakeAt` that never fired, or, when none of
those, no next step. It reads only: no writes, no wakes, no job, no alert; a rerun reports the same.

Needs you, the sidebar's needs-you icon, `t3_list_decisions`, the Work page and the owner's turn
block share one answerable view (`answerable.ts`). A waiting item is answerable only with a current
card (its revision is the item's) and no future wake. A future wake defers it, even past its due
date; a snooze past its deadline is told to the owner alone, in its health review. Anything else
awaits the owner's repair: its turn block says William can't see it until it re-asks or moves it on.
`t3_list_decisions` gives each card a `state` (`answerable`, `deferred`, `stale`) in the order to
answer, and `waiting` lists waiting items with no card up. When a deferred item's wake comes, its
owner is woken once to recheck; a settled card never comes back, and asking again raises a new one.

An owner refreshes its open card by asking again with `expectedRevision` (the item's `revision`
as it read it); a refresh of an item that changed since is refused. The same options and kind of
ask amend the card in place: no new card, no notification, and the unsent answer William was typing
stays. A change to what a click approves (options, intents, kind of ask) is refused unless the ask
says what `changed`; then the item moves to a new revision, the old card is superseded (its history
kept, reason `replaced: …`), and the new card opens with "What changed: …" above its question. Consent
never carries over: William's answer to the replaced card, from a stale window or the phone, reaches
the owner once as a `Late answer` wake for what that card asked, and he is told it approved nothing
on the new card. Cards never push, so a refresh never notifies twice.

Closing an item another thread assigned answers to that thread. Done wakes it with the result; a
drop hands the item back (`Dropped <id> … · reason: … · handed back to replan, not done`), never as
success or permission to go on. Agents must say why in `result` to drop an assignment. If the
requester has its own item blocked on the dropped one, the handback names it and stands in for
that item's `Dependency dropped` wake, so the requester wakes once; other threads' dependents wake
to replan, and none of them resolve. Reopening the item before the handback is delivered cancels it,
and a thread dropping its own (or William's) item wakes nobody.

Use `t3_request_decision` in the owning thread with an item ref or ID, a question, a
recommendation, optional choices and an optional `attachment` (the post, chart, page or links the
decision is about; see Card attachments above). The card stays open through later turns and restarts, and the
phone gets the same "waiting for input" push as any question. The answer queues a follow-up that
the agent reads as `Work-item decision for <item id>, revision N.` then the answer, and closes the
same item revision. Dismissing the card leaves the item open. If the item changed after the card was
raised, the answer still goes back, with a second sentence naming the item's current revision and
status (`The item is now at revision M, status "blocked": it changed after the card was raised, so
it was not closed. Set its status yourself.`), and the item stays as it is. An answer that can't be
delivered (the item is gone) stays on the card with its reason and a Retry.

An item has one open card; its states are in the `workItems` entry's lifecycle table. The tool fits long text rather than refusing the card: the question to 1000
characters, the recommendation to 2000, a choice's label to 80 (its full text moves into its
description) and description to 400, each cut with "…"; choices past the sixth are listed in the
recommendation.

A thread can be named by its stored id or by the uuid or hash at its end: `thread:project:<project>:<uuid>`
(a thread a scheduled task or workflow made in a project), `mcp:<uuid>` and `mcp:launch:<hash>` (threads
agents made or launched) all resolve to the stored id (`threadIds.ts`). `item_add`'s owner,
`item_list`'s thread, a `workerThreadId` link and the CLI's `--thread`, `--worker` and `--requester`
are resolved on the way in, so items, wakes and event follow-ups always key on the stored id.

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
  --note "From the 9am say" --wake 2026-12-06T09:00:00-08:00 --link https://example.com
bin/t3-items update W2 --thread <ownerThreadId> --status done        # --wake "" clears a wake
bin/t3-items get W2 --thread <ownerThreadId>
bin/t3-items list --thread <ownerThreadId> --all
bin/t3-items list --wakes                                           # every thread's items with a wake
bin/t3-items withdraw W2 --thread <ownerThreadId> --reason "settled in chat"   # {"withdrawn": false, ...} when none is open
bin/t3-items decisions [--thread <id>]                              # open decision cards, with age
bin/t3-items next-wake --thread <threadId> --source ea-jobs --at 2026-12-08T10:42:00-08:00 --label heartbeat
bin/t3-items next-wake --thread <threadId> --source ea-jobs --clear
```

`next-wake` is the contract for an outside scheduler that wakes a thread (ea-jobs heartbeats,
calendar boxes): each time it plans the thread's next wake, it says when, and the Agents shelf
counts it with the thread's item wakes and scheduled tasks. It keeps one row per thread and source
in the store's `next_wakes` table (`thread_id`, `source`, `at` in epoch ms, `label`, `updated_at`),
replaced on each call; `--clear` withdraws it (prints `"cleared": false` when there was none). It
wakes nothing itself. A reported time that has passed stops counting as the next wake; for 24 hours
after, the shelf marks it as missed once it is 30 minutes late and the thread has not run since,
so a scheduler that stops reporting shows up rather than leaving a stale time. `--thread` takes
every id form above. Output: `{ threadId, source, at, label?, updatedAt }`.

By default the CLI uses `$T3_WORK_ITEMS_DB`, or else `${T3CODE_HOME:-~/.t3}/userdata/personal-work-items.sqlite`,
which is the live server's `<stateDir>` (`--base-dir ~/.t3`). Pass `--db` to use another file.
Readers may rely on the `work_items` table and its `id`, `owner_thread_id`, `seq`, `title`, `status`
and `wake_at` columns. `wake_at` holds epoch milliseconds, and the ref is `W` followed by `seq`.

## Update swap

When the fork server has a newer build staged (a passing upstream sync or a merged fix runs
`t3_personal_server.py build`), a small banner at the top of the window offers "Swap now", with
the running agents as information ("5 agents running · they'll resume"). It runs the tool's
`restart` with `T3_PERSONAL_SWAP_CLICKED=1`, the only swap the tool allows (agents only stage
builds). The tool hands itself to launchd, swaps the slot and restarts without waiting for idle:
on SIGTERM the server finishes MCP tool calls in flight for up to 15 s and answers new ones
"restarting, retry" (`personal/shutdownDrain.ts`), upstream's recovery resumes running turns,
and a turn parked on a question keeps its question open and gets a one-line notice
(`personal/restartNotice.ts`). Once the server comes back on the requested sha, the window that
clicked reloads once and says "Updated to <sha>". A failure shows the tool's error, and says when
it rolled back.

`apps/server/src/personal/updateSwap/` serves `GET /api/personal/update` and `POST
/api/personal/update/{swap,cancel}`, and keeps the swap in `<stateDir>/personal/update-swap.json`
so the restarted server can report it. It reads progress from the deploy-once job's log. A dev
server can point every outside path at fakes: `T3_PERSONAL_SERVER_SLOTS` (slot dir with
`state.json`), `T3_PERSONAL_SERVER_LIVE` (the live symlink), `T3_PERSONAL_SWAP_CMD` (must print
`log: <file>` and return; the job appends "restarted on", "error: ..." and "exit N" to that file)
and `T3_PERSONAL_SWAP_CANCEL_CMD`.

The sync only stages a build; it never moves the live checkout. The banner's swap (`restart`)
moves the server and William's window together: once the new server is healthy it installs the
build's signed "T3 Personal.app" and relaunches it (`personalApp`), one quick relaunch instead of a
reload. A build of a revision from before the packager has no app, and its swap leaves the
running window alone.

Feature merges land on a branch ref and ship with `t3_personal_server.py deploy <ref>`, never by
merging in the live checkout.

## Fork routes and William's configuration

Fork features call their `/api/personal/*` routes through `environmentRequest.ts`, never with
their own `fetch`. `requestEnvironmentRoute` sends the request to the environment that owns the
thread, at that connection's own `httpBaseUrl`, with its own credentials: the cookie, a bearer
token, or a DPoP proof (signed, renewed and retried by upstream's
`executeConnectedEnvironmentHttpRequest`). An app-wide route, such as the update pill's, goes to
the first connected environment that answers it (`requestFirstAnswering`), this machine's own
first. Server side, a fork route admits its caller with `authenticateRawRouteWithScope`, which
accepts all three.

William's window, "T3 Personal.app" (`personalApp`), attaches its local environment to the live
fork server at `127.0.0.1:3773` (a desktop bearer session, no desktop control channels). Other
devices, and windows from builds before the attach, reach it as a saved connection paired with
their DPoP key, where nothing comes from a "primary" environment, so a feature that passes in a dev
instance can still be missing there. Check every fork feature in that configuration before calling
it done:

```sh
(cd apps/server && vp pack) && (cd apps/desktop && vp pack) && node apps/desktop/scripts/ensure-electron-runtime.mjs
node apps/desktop/scripts/personal/remote-env-check.mjs --out <dir>
```

The script starts a second fork server (its own home, fake build slots, Replay (dev) provider), a
web dev server, and dev Electron with the local environment off, its own `HOME` and a mock
keychain, so it never meets the live window. It pairs Electron to the server through the UI,
prints the connection kind (`dpop-access-token`), checks that the work items strip and the update
pill appear, that an answer William types in a chat closes another thread's card through
`t3_record_answer` (marked on its history, delivered to the owner), that a decision card raised by an agent (a mock ACP agent whose turn stays open, called
through its own MCP credential) shows its text attachment and Open button, that a Watch set from the
palette survives a reload, that the palette's "Default tools…" opens Settings › Personal with the
server's defaults listed, that an agent's SOUL.md dialog reads the paired server and the ACP agent is
sent the committed soul, that first-message recall (switched on in Settings › Personal, against this Mac's
vault-search) shows "Recalled 1 note" for a call-audio message and nothing for its follow-up or
"gift ideas" notes, that a call set on the call store (no audio) sits in the composer as one unit
right before the model picker on the call's thread (no pill, one Hang up and one Mute, no row
overflow at 1440 and 900 px) and as a pill on another thread, whose "← David · 3:12" leads back,
that the idle row keeps the call button before the picker and no mic, saves screenshots, and
stops everything. Extend its checks when a new feature calls a
fork route. It launches Electron directly: `dev-electron.mjs` would take over `t3code-dev://`
links from the live window. It runs quiet (`quietChecks`): Electron never activates or shows in front, the
focus guard fails the check if it does, and screenshots still save; `--show` lets the window come
forward.
