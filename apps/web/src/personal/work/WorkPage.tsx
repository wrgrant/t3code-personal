import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";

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
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { openWorkItemDetails } from "../workItems/workItemsStore";
import { useWorkIndexPoll, useWorkIndexStore } from "./workIndexStore";
import { STATUS_BADGE_VARIANT, useStatusLabels } from "./workPresentation";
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

function WorkRow(props: { item: IndexedWorkItem; indexes: ReadonlyArray<WorkIndex> }) {
  const { item, indexes } = props;
  const gt = useGT();
  const statusLabels = useStatusLabels();
  const openThread = useOpenThread();
  const ownerTitle = threadTitle(indexes, item.ownerThreadId) ?? gt`Untitled thread`;
  const requesterTitle = item.requester === WILLIAM ? null : threadTitle(indexes, item.requester);
  const workerThreadId = item.links.workerThreadId;
  const workerTitle = workerThreadId ? threadTitle(indexes, workerThreadId) : null;
  const open = () => openThread(item.environmentId, item.ownerThreadId, item.id);
  return (
    <li
      role="link"
      tabIndex={0}
      data-testid="work-row"
      aria-label={`${item.ref} ${item.title}`}
      onClick={open}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Enter" && event.target === event.currentTarget) open();
      }}
      className="group/work-row grid cursor-pointer grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1.5 text-sm outline-none hover:bg-accent/50 focus-visible:bg-accent/60 @5xl/work:grid-cols-[2.5rem_minmax(0,1fr)_auto_9rem_7rem_1.25rem_3.5rem]"
    >
      <span className="font-mono text-xs text-muted-foreground">{item.ref}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-foreground">{item.title}</span>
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
      <Badge size="sm" variant={STATUS_BADGE_VARIANT[item.status]} className="justify-self-start">
        {statusLabels[item.status]}
      </Badge>
      <span className="hidden min-w-0 text-xs text-muted-foreground @5xl/work:flex">
        <ThreadLink label={ownerTitle} onOpen={open} />
      </span>
      <span className="hidden min-w-0 text-xs text-muted-foreground @5xl/work:flex">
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
      <span className="hidden text-muted-foreground @5xl/work:flex">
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
      <span className="hidden text-end text-xs text-muted-foreground tabular-nums @5xl/work:block">
        {formatRelativeTimeLabel(item.updatedAt)}
      </span>
    </li>
  );
}

/**
 * The Work page: look up any work item across every thread and jump to it. A lookup, not a board:
 * no counts, no grouping, nothing that asks to be checked.
 */
export function WorkPage() {
  const gt = useGT();
  const navigate = useNavigate();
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
  const rows = filterWorkItems(all, filters);
  const update = (patch: WorkSearch) =>
    void navigate({
      to: WORK_PATH,
      search: (previous: WorkSearch) => {
        const next: Record<string, string> = {};
        for (const [key, value] of Object.entries({ ...previous, ...patch })) {
          if (typeof value === "string" && value !== "" && !(key === "status" && value === "open"))
            next[key] = value;
        }
        return next;
      },
      replace: true,
    } as never);

  const statusOptions: ReadonlyArray<{ value: StatusFilter; label: string }> = [
    { value: "open", label: gt`Open` },
    { value: "waiting", label: gt`Waiting on you` },
    { value: "working", label: gt`Worker on it` },
    { value: "blocked", label: gt`Blocked` },
    { value: "closed", label: gt`Closed` },
  ];
  const filtered =
    filters.q !== "" || filters.owner !== undefined || filters.requester !== undefined;

  return (
    <SidebarInset
      {...workspaceAreaProps("work", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="@container/work flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Work breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, work items across every thread">Work</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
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
              className="max-w-full overflow-x-auto"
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
            {rows.length > 0 ? (
              <ul className="-mx-2 flex flex-col" aria-label={gt`Work items`}>
                {rows.map((item) => (
                  <WorkRow key={`${item.environmentId}:${item.id}`} item={item} indexes={indexes} />
                ))}
              </ul>
            ) : loaded ? (
              <p role="status" className="py-10 text-center text-sm text-muted-foreground">
                {filtered ? <T>No items match</T> : <T>Nothing here</T>}
              </p>
            ) : null}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}
