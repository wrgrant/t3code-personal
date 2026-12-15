import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon, PaperclipIcon } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useState } from "react";

import { PullRequestSearchInput } from "~/components/pullRequest/PullRequestListFilters";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { SidebarInset } from "~/components/ui/sidebar";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { NextActionLabel } from "../workItems/WorkItemDecisionCard";
import type { WorkItemNeeds } from "../workItems/workItemsClient";
import { openWorkItemDetails } from "../workItems/workItemsStore";
import { WorkDetailPane } from "./WorkDetailPane";
import {
  dueUrgency,
  inboxCounts,
  inboxGroups,
  moveSelection,
  NEEDS_FILTERS,
  nextAsk,
} from "./workInbox";
import { refreshWorkIndex, useWorkIndexPoll, useWorkIndexStore } from "./workIndexStore";
import { STATUS_BADGE_VARIANT, useNeedsLabels, useStatusLabels } from "./workPresentation";
import {
  type FilterChoice,
  filterWorkItems,
  indexedItems,
  type IndexedWorkItem,
  ownerChoices,
  requesterChoices,
  type StatusFilter,
  threadTitle,
  WILLIAM,
  type WorkFilters,
  type WorkIndex,
  WORK_PATH,
} from "./workSearch";

type WorkSearch = Partial<WorkFilters>;

/** Opens a thread; for the owner, with the item's details open in the strip. */
function useOpenThread() {
  const navigate = useNavigate();
  return (environmentId: EnvironmentId, threadId: string, itemId?: string) => {
    if (itemId !== undefined) openWorkItemDetails(threadId, itemId);
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };
}

/** A pick-one filter whose long list of threads scrolls; "Any" clears it. */
function ChoiceMenu(props: {
  label: string;
  anyLabel: string;
  value: string | undefined;
  choices: ReadonlyArray<FilterChoice>;
  onChange: (value: string | undefined) => void;
}) {
  const current = props.choices.find((choice) => choice.value === props.value);
  return (
    <Menu>
      <MenuTrigger
        aria-label={props.label}
        render={<Button variant={current ? "secondary" : "outline"} />}
        className="max-w-56 min-w-0"
      >
        <span className="truncate">{current ? current.label : props.label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" className="max-h-80 overflow-y-auto">
        <MenuRadioGroup
          value={props.value ?? ""}
          onValueChange={(next) => props.onChange(next === "" ? undefined : String(next))}
        >
          <MenuRadioItem value="">{props.anyLabel}</MenuRadioItem>
          {props.choices.map((choice) => (
            <MenuRadioItem key={choice.value} value={choice.value}>
              <span className="max-w-72 truncate">{choice.label}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function ThreadLink(props: { label: string; onOpen: () => void; className?: string }) {
  return (
    <button
      type="button"
      className={`truncate text-start hover:text-foreground hover:underline ${props.className ?? ""}`}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        props.onOpen();
      }}
    >
      {props.label}
    </button>
  );
}

const rowKey = (item: IndexedWorkItem) => `${item.environmentId}:${item.id}`;

/** A due date as William reads it, such as "Dec 11"; highlighted when today, tomorrow or past. */
function DueChip({ due, now }: { due: string; now: Date }) {
  const gt = useGT();
  const urgency = dueUrgency(due, now);
  const day = new Date(`${due.slice(0, 10)}T12:00:00`);
  const label =
    urgency === "today"
      ? gt`Due today`
      : urgency === "tomorrow"
        ? gt`Due tomorrow`
        : gt`Due ${{ date: day.toLocaleDateString(undefined, { month: "short", day: "numeric" }) }}`;
  return (
    <Badge
      size="sm"
      variant={urgency === null ? "outline" : urgency === "overdue" ? "error" : "warning"}
      data-urgent={urgency !== null}
    >
      {label}
    </Badge>
  );
}

function WorkRow(props: {
  item: IndexedWorkItem;
  indexes: ReadonlyArray<WorkIndex>;
  selected: boolean;
  onSelect: () => void;
  now: Date;
}) {
  const { item, indexes } = props;
  const gt = useGT();
  const statusLabels = useStatusLabels();
  const needsLabels = useNeedsLabels();
  const openThread = useOpenThread();
  const ownerTitle = threadTitle(indexes, item.ownerThreadId) ?? gt`Untitled thread`;
  const requesterTitle = item.requester === WILLIAM ? null : threadTitle(indexes, item.requester);
  const workerThreadId = item.links.workerThreadId;
  const workerTitle = workerThreadId ? threadTitle(indexes, workerThreadId) : null;
  const open = () => openThread(item.environmentId, item.ownerThreadId, item.id);
  const asking = item.status === "waiting on William" && item.card !== undefined;
  return (
    <li
      role="option"
      aria-selected={props.selected}
      tabIndex={-1}
      data-testid="work-row"
      data-key={rowKey(item)}
      aria-label={`${item.ref} ${item.title}`}
      onClick={props.onSelect}
      className={`group/work-row grid cursor-pointer grid-cols-[2.5rem_minmax(0,1fr)_auto] items-start gap-x-3 rounded-md px-2 py-1.5 text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-selected:bg-accent @5xl/work:grid-cols-[2.5rem_minmax(0,1fr)_auto_9rem_7rem_1.25rem_3.5rem]`}
    >
      <span className="pt-0.5 font-mono text-xs text-muted-foreground">{item.ref}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-foreground">{item.title}</span>
        {asking ? (
          <span className="line-clamp-2 text-xs text-muted-foreground" data-testid="next-action">
            <NextActionLabel>{gt`Next action`}</NextActionLabel> {item.card!.question}
          </span>
        ) : null}
        {/* Narrow: the columns fold into one quiet line under the title. */}
        <span className="truncate text-xs text-muted-foreground @5xl/work:hidden">
          {ownerTitle}
          {item.requester === WILLIAM
            ? null
            : ` · ${gt`from ${{ requester: requesterTitle ?? item.requester }}`}`}
          {" · "}
          {formatRelativeTimeLabel(item.updatedAt)}
        </span>
      </span>
      <span className="flex flex-wrap items-center justify-end gap-1 justify-self-end pt-0.5 @5xl/work:justify-self-start">
        {asking && item.card!.attached ? (
          <PaperclipIcon
            aria-label={gt`Has an attachment`}
            className="size-3.5 text-muted-foreground"
          />
        ) : null}
        {item.due !== undefined && asking ? <DueChip due={item.due} now={props.now} /> : null}
        {asking && item.needs !== undefined ? (
          <Badge size="sm" variant="info">
            {needsLabels[item.needs]}
          </Badge>
        ) : (
          <Badge size="sm" variant={STATUS_BADGE_VARIANT[item.status]}>
            {statusLabels[item.status]}
          </Badge>
        )}
      </span>
      <span className="hidden min-w-0 pt-0.5 text-xs text-muted-foreground @5xl/work:flex">
        <ThreadLink label={ownerTitle} onOpen={open} />
      </span>
      <span className="hidden min-w-0 pt-0.5 text-xs text-muted-foreground @5xl/work:flex">
        {item.requester === WILLIAM ? (
          <span>
            <T>You</T>
          </span>
        ) : requesterTitle === null ? (
          <span className="truncate">{item.requester}</span>
        ) : (
          <ThreadLink
            label={requesterTitle}
            onOpen={() => openThread(item.environmentId, item.requester)}
          />
        )}
      </span>
      <span className="hidden pt-0.5 text-muted-foreground @5xl/work:flex">
        {workerThreadId ? (
          <SharedTooltipTrigger
            label={workerTitle ?? gt`Worker thread`}
            render={
              <button
                type="button"
                aria-label={gt`Open worker thread`}
                className="rounded p-0.5 hover:text-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  openThread(item.environmentId, workerThreadId);
                }}
              >
                <MessageSquareIcon className="size-3.5" />
              </button>
            }
          />
        ) : null}
      </span>
      <span className="hidden pt-0.5 text-end text-xs text-muted-foreground tabular-nums @5xl/work:block">
        {formatRelativeTimeLabel(item.updatedAt)}
      </span>
    </li>
  );
}

const focusRow = (key: string | undefined) => {
  if (key === undefined) return;
  document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus();
};

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * The Work page: every work item across every thread, and William's inbox. Waiting on you splits
 * by what each ask needs; selecting a row shows its card beside the list, answered there as in
 * its thread. j/k or the arrows move, Enter selects, Esc clears.
 */
export function WorkPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = useOpenThread();
  const needsLabels = useNeedsLabels();
  useWorkIndexPoll();
  const search = useSearch({ strict: false }) as WorkSearch;
  const { indexes, loaded } = useWorkIndexStore();
  const all = indexedItems(indexes);
  const filters: WorkFilters = {
    q: search.q ?? "",
    status: search.status ?? "open",
    owner: search.owner,
    requester: search.requester,
  };
  const matching = filterWorkItems(all, filters);
  const inbox = filters.status === "waiting";
  const needsFilter = search.needs ?? "all";
  const groups = inbox ? inboxGroups(matching, needsFilter) : undefined;
  const rows =
    groups === undefined ? matching : [...groups.asked, ...groups.deferred, ...groups.repair];
  const counts = inbox ? inboxCounts(matching) : undefined;
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  // The ask just answered, shown above the next one the page moved to.
  const [previous, setPrevious] = useState<
    { readonly key: string; readonly ref: string; readonly answer: string } | undefined
  >(undefined);
  // Due dates are read against the day the page opened; the index poll doesn't need a clock.
  const [now] = useState(() => new Date());
  // From every item, not just the rows, so the pane stays on an item its answer just closed.
  const selected = all.find((item) => rowKey(item) === selectedKey);
  const connected = useConnectedEnvironmentIds();

  const update = (patch: WorkSearch) =>
    void navigate({
      to: WORK_PATH,
      search: (previous: WorkSearch) => {
        const next: Record<string, string> = {};
        for (const [key, value] of Object.entries({ ...previous, ...patch })) {
          if (typeof value === "string" && value !== "" && !(key === "status" && value === "open"))
            next[key] = value;
        }
        if (next.status !== "waiting") delete next.needs;
        return next;
      },
      replace: true,
    } as never);

  const onKeyDown = (event: KeyboardEvent) => {
    if (isTyping(event.target)) return;
    const keys = rows.map(rowKey);
    const current = (event.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      focusRow(moveSelection(keys, current ?? selectedKey, 1));
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(moveSelection(keys, current ?? selectedKey, -1));
    } else if (event.key === "Enter" && current !== undefined) {
      event.preventDefault();
      setSelectedKey(current);
    }
  };
  // Esc clears the selection from anywhere but a field, including when focus left with the row
  // (a narrow window shows the pane in place of the list).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a document keydown listener held while a row is selected
  useEffect(() => {
    if (selectedKey === undefined) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isTyping(event.target)) return;
      event.preventDefault();
      setSelectedKey(undefined);
      requestAnimationFrame(() => focusRow(selectedKey));
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [selectedKey]);

  const statusOptions: ReadonlyArray<{ value: StatusFilter; label: string }> = [
    { value: "open", label: gt`Open` },
    { value: "waiting", label: gt`Waiting on you` },
    { value: "working", label: gt`Worker on it` },
    { value: "blocked", label: gt`Blocked` },
    { value: "closed", label: gt`Closed` },
  ];
  const filtered =
    filters.q !== "" || filters.owner !== undefined || filters.requester !== undefined;
  const renderRows = (items: ReadonlyArray<IndexedWorkItem>) =>
    items.map((item) => (
      <WorkRow
        key={rowKey(item)}
        item={item}
        indexes={indexes}
        selected={rowKey(item) === selectedKey}
        onSelect={() => setSelectedKey(rowKey(item))}
        now={now}
      />
    ));

  return (
    <SidebarInset
      {...workspaceAreaProps("work", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
        onKeyDown={onKeyDown}
      >
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Work breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, work items across every thread">Work</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1">
          <div
            className={`@container/work topbar-scroll-fade scrollbar-gutter-both min-h-0 min-w-0 flex-1 overflow-y-auto ${selected ? "hidden md:block md:max-w-[min(44rem,50%)]" : ""}`}
          >
            <WorkspacePageContainer width="expanded" className="min-h-full gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 basis-full @lg/work:min-w-48 @lg/work:basis-0 @lg/work:flex-1">
                  <PullRequestSearchInput
                    value={filters.q}
                    label={gt`Search work items`}
                    placeholder={gt`Search by title, note or ref`}
                    busy={!loaded}
                    onChange={(q) => update({ q })}
                    onSubmit={(q) => update({ q })}
                  />
                </div>
                <ChoiceMenu
                  label={gt`Owner`}
                  anyLabel={gt`Any owner`}
                  value={filters.owner}
                  choices={ownerChoices(all, indexes)}
                  onChange={(owner) => update({ owner: owner ?? "" })}
                />
                <ChoiceMenu
                  label={gt`Requester`}
                  anyLabel={gt`Anyone`}
                  value={filters.requester}
                  choices={requesterChoices(all, indexes, gt`You`)}
                  onChange={(requester) => update({ requester: requester ?? "" })}
                />
              </div>
              <ToggleGroup
                aria-label={gt`Status`}
                className="max-w-full flex-wrap"
                value={[filters.status]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value !== undefined) update({ status: value as StatusFilter });
                }}
              >
                {statusOptions.map((option) => (
                  <Toggle key={option.value} value={option.value}>
                    {option.label}
                  </Toggle>
                ))}
              </ToggleGroup>
              {counts !== undefined ? (
                <ToggleGroup
                  aria-label={gt`Kind of ask`}
                  size="sm"
                  className="max-w-full flex-wrap"
                  value={[needsFilter]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value !== undefined)
                      update({ needs: value === "all" ? undefined : (value as WorkItemNeeds) });
                  }}
                >
                  {NEEDS_FILTERS.map((kind) => (
                    <Toggle key={kind} value={kind}>
                      {kind === "all" ? gt`All waiting` : needsLabels[kind]}
                      <span className="ms-1 text-muted-foreground tabular-nums">
                        {counts[kind]}
                      </span>
                    </Toggle>
                  ))}
                </ToggleGroup>
              ) : null}
              {rows.length > 0 ? (
                <div className="-mx-2 flex flex-col gap-3">
                  <ul
                    role="listbox"
                    className="flex flex-col"
                    aria-label={gt`Work items`}
                    tabIndex={0}
                    onFocus={(event) => {
                      if (event.target === event.currentTarget)
                        focusRow(selectedKey ?? rows.map(rowKey)[0]);
                    }}
                  >
                    {renderRows(groups === undefined ? rows : groups.asked)}
                  </ul>
                  {groups !== undefined && groups.deferred.length > 0 ? (
                    <section aria-label={gt`Deferred`} className="flex flex-col gap-1">
                      <h2 className="px-2 text-xs font-medium text-muted-foreground">
                        <T>Deferred: back when its wake comes</T>
                      </h2>
                      <ul role="listbox" className="flex flex-col" aria-label={gt`Deferred`}>
                        {renderRows(groups.deferred)}
                      </ul>
                    </section>
                  ) : null}
                  {groups !== undefined && groups.repair.length > 0 ? (
                    <section aria-label={gt`Awaiting its agent`} className="flex flex-col gap-1">
                      <h2 className="px-2 text-xs font-medium text-muted-foreground">
                        <T>Awaiting its agent: no current ask to answer</T>
                      </h2>
                      <ul
                        role="listbox"
                        className="flex flex-col"
                        aria-label={gt`Awaiting its agent`}
                      >
                        {renderRows(groups.repair)}
                      </ul>
                    </section>
                  ) : null}
                </div>
              ) : loaded ? (
                <p role="status" className="py-10 text-center text-sm text-muted-foreground">
                  {filtered ? <T>No items match</T> : <T>Nothing here</T>}
                </p>
              ) : null}
            </WorkspacePageContainer>
          </div>
          {selected !== undefined ? (
            <div className="scrollbar-gutter-both min-h-0 min-w-0 flex-1 overflow-y-auto border-border border-s px-5 pt-6 pb-12">
              <WorkDetailPane
                key={rowKey(selected)}
                item={selected}
                onOpenThread={() =>
                  openThread(selected.environmentId, selected.ownerThreadId, selected.id)
                }
                previous={previous?.key === selectedKey ? previous : undefined}
                onAnswered={(answer) => {
                  if (connected.length > 0) void refreshWorkIndex([...connected]);
                  // The pile moves on: the next ask opens, with this answer noted above it.
                  const next = nextAsk(
                    rows.map((row) => ({ key: rowKey(row), asks: row.card !== undefined })),
                    rowKey(selected),
                  );
                  if (next === undefined) return;
                  setPrevious({ key: next, ref: selected.ref, answer });
                  setSelectedKey(next);
                }}
                onClose={() => {
                  setSelectedKey(undefined);
                  focusRow(rowKey(selected));
                }}
              />
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
