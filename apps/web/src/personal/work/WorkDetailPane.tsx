import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { CheckIcon, CodeIcon, MessageSquareIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { isMarkdownPreviewFile } from "~/components/files/filePreviewMode";
import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  ItemUnsentAnswer,
  useDecisionAttachment,
  WorkItemDecisionCard,
} from "../workItems/WorkItemDecisionCard";
import type { IndexedWorkItem } from "./workSearch";

// T3's own file viewer (markdown, images, video, PDFs), as the thread's side panel shows files.
const FilePreviewPanel = lazy(() => import("~/components/files/FilePreviewPanel"));

/** A note longer than this many lines starts collapsed. */
const NOTE_LINES = 6;

const parentOf = (path: string) => path.slice(0, Math.max(1, path.lastIndexOf("/")));

const isFilePath = (target: string) => target.startsWith("/");

/**
 * The selected item, beside the list: its open card, answered here exactly as in its thread, with
 * the card's attachment inside it and any file the card links to open below. An item with no card
 * shows its note. "Open thread" goes to the owner thread.
 */
export function WorkDetailPane(props: {
  item: IndexedWorkItem;
  /** The ask answered just before this one was selected, shown once above it. */
  previous?: { readonly ref: string; readonly answer: string } | undefined;
  onOpenThread: () => void;
  /** After an answer is sent; the server settles the item or keeps it waiting (`answerOutcome`). */
  onAnswered: (answer: string) => void;
  onClose: () => void;
}) {
  const { item } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(item.environmentId, ThreadId.make(item.ownerThreadId));
  // The card as selected: answering closes the card (and settles the item, or not), but the pane
  // keeps the answer and the file it was about.
  const [card] = useState(item.card);
  // The card's first linked file opens with it; William can open another or close it.
  const loaded = useDecisionAttachment(threadRef, card?.requestId ?? "", card?.question);
  const firstFile = loaded?.attachment?.open?.find((link) => isFilePath(link.target))?.target;
  const [chosen, setFile] = useState<string | null | undefined>(undefined);
  const file = chosen === undefined ? firstFile : (chosen ?? undefined);
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  return (
    <section
      aria-label={gt`Selected item`}
      data-testid="work-detail"
      className="flex min-h-0 min-w-0 flex-col gap-3"
    >
      <div className="flex items-start gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <span className="me-2 font-mono text-xs text-muted-foreground">{item.ref}</span>
          {item.title}
        </h2>
        <Button size="xs" variant="outline" onClick={props.onOpenThread}>
          <MessageSquareIcon />
          <T>Open thread</T>
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      </div>
      {props.previous !== undefined && answered === undefined && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckIcon className="size-3.5 text-success-foreground" />
          {gt`Answered ${{ ref: props.previous.ref }}: ${{ answer: props.previous.answer }}`}
        </p>
      )}
      {answered !== undefined ? (
        <p role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <CheckIcon className="size-3.5 text-success-foreground" />
          {gt`Answered: ${{ answer: answered }}`}
        </p>
      ) : card !== undefined ? (
        <WorkItemDecisionCard
          key={card.requestId}
          threadRef={threadRef}
          cwd={undefined}
          requestId={card.requestId}
          label={gt`Next action`}
          onOpenFile={setFile}
          onAnswered={(text) => {
            setAnswered(text);
            props.onAnswered(text);
          }}
          closed={
            <p role="status" className="text-sm text-muted-foreground">
              <T>No open card</T>
            </p>
          }
        />
      ) : (
        <ItemUnsentAnswer threadRef={threadRef} itemId={item.id} />
      )}
      {file !== undefined && (
        <AttachedFile path={file} item={item} threadRef={threadRef} onClose={() => setFile(null)} />
      )}
      {item.note !== undefined && <Note text={item.note} />}
    </section>
  );
}

function Note({ text }: { text: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const long = text.split("\n").length > NOTE_LINES || text.length > NOTE_LINES * 90;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p
        className="whitespace-pre-wrap break-words text-muted-foreground"
        style={
          open || !long
            ? undefined
            : {
                WebkitLineClamp: NOTE_LINES,
                display: "-webkit-box",
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }
        }
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          className="self-start text-xs text-muted-foreground hover:text-foreground hover:underline"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? gt`Show less` : gt`Show more`}
        </button>
      )}
    </div>
  );
}

function AttachedFile(props: {
  path: string;
  item: IndexedWorkItem;
  threadRef: ReturnType<typeof scopeThreadRef>;
  onClose: () => void;
}) {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const noop = () => undefined;
  const markdown = isMarkdownPreviewFile(props.path);
  const [source, setSource] = useState(false);
  return (
    <div className="flex min-h-[28rem] flex-col overflow-hidden rounded-lg border border-border">
      <div className="flex min-h-7 items-center gap-2 border-border border-b px-3 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {props.path.slice(props.path.lastIndexOf("/") + 1)}
        </span>
        {markdown && (
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={source}
            onClick={() => setSource((value) => !value)}
          >
            <CodeIcon />
            {gt`Source`}
          </Button>
        )}
        <Button size="icon-xs" variant="ghost" aria-label={gt`Close file`} onClick={props.onClose}>
          <XIcon />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {markdown && !source ? (
          <RenderedMarkdownFile path={props.path} item={props.item} threadRef={props.threadRef} />
        ) : (
          <Suspense fallback={null}>
            <FilePreviewPanel
              key={props.path}
              environmentId={props.item.environmentId}
              cwd={parentOf(props.path)}
              projectName=""
              relativePath={props.path}
              threadRef={props.threadRef}
              composerDraftTarget={props.threadRef}
              keybindings={keybindings}
              availableEditors={[]}
              openInShortcutEnabled={false}
              revealLine={null}
              revealRequestId={0}
              onOpenFile={noop}
              onNavigateFolder={noop}
              folderTrail={undefined}
              onPendingChange={noop}
              selectedFilePending={false}
              workspaceMutationId={null}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}

/**
 * A markdown file the card links to, such as a brief's index.md, rendered as the chat renders
 * markdown. The file viewer's own render toggle is a preference shared with every thread, so the
 * pane renders it here instead; Source opens the file viewer.
 */
function RenderedMarkdownFile(props: {
  path: string;
  item: IndexedWorkItem;
  threadRef: ReturnType<typeof scopeThreadRef>;
}) {
  const cwd = parentOf(props.path);
  const file = useProjectFileQuery(props.item.environmentId, cwd, props.path);
  if (file.data === null) {
    return file.error === null ? (
      <div className="m-3 h-24 animate-pulse rounded bg-muted/40" aria-busy="true" />
    ) : (
      <p role="alert" className="px-3 py-2 text-sm text-muted-foreground">
        {file.error}
      </p>
    );
  }
  return (
    <div data-testid="rendered-markdown" className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <ChatMarkdown
        text={file.data.contents}
        cwd={cwd}
        threadRef={props.threadRef}
        environmentId={props.item.environmentId}
      />
    </div>
  );
}
