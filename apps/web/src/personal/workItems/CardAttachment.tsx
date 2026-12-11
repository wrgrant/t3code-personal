import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CodeIcon, ExternalLinkIcon, FileIcon, Maximize2Icon, Minimize2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import ChatMarkdown from "~/components/ChatMarkdown";
import { useOpenLink } from "~/browser/useOpenLink";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import { Button } from "~/components/ui/button";
import { useRightPanelStore } from "~/rightPanelStore";
import { looksLikeMarkdown } from "./decisionCards";
import type { CardAttachment } from "./workItemsClient";

/** Collapsed, an attachment leaves the card compact; expanded, it grows in place, never over it. */
const COLLAPSED_PX = { page: 240, image: 240, text: 192 } as const;
const EXPANDED = "55dvh";

type Kind = keyof typeof COLLAPSED_PX;

const kindOf = (attachment: CardAttachment): Kind | undefined =>
  attachment.page !== undefined
    ? "page"
    : attachment.image !== undefined
      ? "image"
      : attachment.text !== undefined
        ? "text"
        : undefined;

const isWebUrl = (target: string) => /^https?:\/\//iu.test(target);

/**
 * The card's attachment, for a connected thread: asset URLs for a page or image, and Open buttons
 * that open a URL in the preview (or the browser) and a file in the side panel.
 */
export function useCardAttachment(
  attachment: CardAttachment | null | undefined,
  threadRef: ScopedThreadRef,
  /** Where a file link opens; by default the thread's side panel. */
  onOpenFile?: (path: string) => void,
) {
  const urls = useAssetUrls(threadRef.environmentId, attachmentResources(attachment));
  const openLink = useOpenLink(threadRef);
  if (attachment === null || attachment === undefined) return { body: null, actions: null };
  const src = urls[0] ?? null;
  return {
    body:
      kindOf(attachment) === undefined ? null : (
        <CardAttachmentView attachment={attachment} src={src} threadRef={threadRef} />
      ),
    actions: (
      <OpenButtons
        links={attachment.open ?? []}
        onOpen={(target) => {
          if (isWebUrl(target)) void openLink(target).catch(() => undefined);
          else if (onOpenFile !== undefined) onOpenFile(target);
          else useRightPanelStore.getState().openFile(threadRef, target);
        }}
      />
    ),
  };
}

const attachmentResources = (attachment: CardAttachment | null | undefined) =>
  attachment?.page !== undefined
    ? [
        {
          _tag: "attachment" as const,
          attachmentId: attachment.page,
          fileName: `${attachment.title ?? "page"}.html`,
          mimeType: "text/html",
          disposition: "inline" as const,
        },
      ]
    : attachment?.image !== undefined
      ? [{ _tag: "attachment" as const, attachmentId: attachment.image }]
      : [];

/** One button per link, beside the card's title: the label says what opens. */
export function OpenButtons({
  links,
  onOpen,
}: {
  links: CardAttachment["open"] & {};
  onOpen: (target: string) => void;
}) {
  const gt = useGT();
  if (links.length === 0) return null;
  return (
    <>
      {links.map((link) => (
        <Button
          key={link.target}
          size="xs"
          variant="outline"
          title={link.target}
          aria-label={gt`Open ${link.label}`}
          onClick={() => onOpen(link.target)}
        >
          {isWebUrl(link.target) ? <ExternalLinkIcon /> : <FileIcon />}
          {link.label}
        </Button>
      ))}
    </>
  );
}

/**
 * The page, image or text the card asks about, below the question and its options. Text is shown
 * whole in a scrolling block, rendered when it is markdown (Source shows it as written); anything
 * taller than the collapsed box gets Expand, which grows it in place so the options stay put.
 */
export function CardAttachmentView({
  attachment,
  src,
  threadRef,
}: {
  attachment: CardAttachment;
  /** The page's or image's asset URL; null while it is minted or when it can't be. */
  src: string | null;
  threadRef?: ScopedThreadRef | undefined;
}) {
  const gt = useGT();
  const kind = kindOf(attachment);
  const [expanded, setExpanded] = useState(false);
  const [contentHeight, setContentHeight] = useState<number | undefined>(undefined);
  const [source, setSource] = useState(false);
  if (kind === undefined) return null;
  const markdown = kind === "text" && looksLikeMarkdown(attachment.text ?? "");
  const collapsed = COLLAPSED_PX[kind];
  const overflows = contentHeight !== undefined && contentHeight > collapsed + 1;
  const maxHeight = expanded ? `min(${EXPANDED}, ${contentHeight ?? collapsed}px)` : collapsed;
  const kindLabel = { page: gt`Page`, image: gt`Image`, text: gt`Text` }[kind];
  const title = attachment.title ?? kindLabel;

  let content: ReactNode;
  if (kind === "text") {
    content = (
      <div
        // A scrolling region a keyboard can reach.
        tabIndex={0}
        className="overflow-y-auto px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        style={{ maxHeight }}
        ref={(node) => {
          if (node !== null) setContentHeight(node.scrollHeight);
        }}
      >
        {markdown && !source ? (
          <ChatMarkdown
            text={attachment.text ?? ""}
            cwd={undefined}
            threadRef={threadRef}
            lineBreaks
            className="text-sm/5"
          />
        ) : (
          <div className="whitespace-pre-wrap break-words text-foreground text-sm/5">
            {attachment.text}
          </div>
        )}
      </div>
    );
  } else if (src === null) {
    content = <div className="h-24 animate-pulse bg-muted/40" aria-busy="true" />;
  } else if (kind === "page") {
    content = (
      <div
        style={{ height: expanded ? maxHeight : Math.min(contentHeight ?? collapsed, collapsed) }}
      >
        <HtmlRenderDocument
          src={src}
          title={title}
          threadRef={threadRef}
          className="block size-full"
          containScroll
          onContentHeight={setContentHeight}
        />
      </div>
    );
  } else {
    content = (
      <img
        src={src}
        alt={title}
        className="mx-auto block max-w-full object-contain"
        style={{ maxHeight }}
        onLoad={(event) => {
          const image = event.currentTarget;
          const width = image.parentElement?.clientWidth ?? image.naturalWidth;
          setContentHeight(image.naturalHeight * Math.min(1, width / image.naturalWidth));
        }}
      />
    );
  }

  return (
    <section
      aria-label={title}
      data-attachment-kind={kind}
      className="overflow-hidden rounded-lg border border-border bg-background/70"
    >
      <div className="flex min-h-7 items-center gap-2 border-border border-b px-3">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{title}</span>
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
        {overflows && (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
            {expanded ? gt`Collapse` : gt`Expand`}
          </Button>
        )}
      </div>
      {content}
    </section>
  );
}
