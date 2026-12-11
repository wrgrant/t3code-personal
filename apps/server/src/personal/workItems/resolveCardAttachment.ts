/**
 * Copies a decision card's local page or image into the attachment store under the thread, so the
 * card keeps showing what was asked about even if the file changes or moves.
 */
// oxlint-disable effecttsgo/node-builtin-import -- pure path string handling for attachment names; no file access.
import * as NodePath from "node:path";

import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as HtmlRender from "../../htmlRender/HtmlRender.ts";
import { loadCaller } from "../../mcp/threadAccess.ts";
import { checkCardAttachment, isPageAttachmentId, openLabel } from "./cardAttachments.ts";
import {
  CARD_ATTACHMENT_LIMITS,
  type CardAttachment,
  type CardAttachmentInput,
  fitText,
} from "./schemas.ts";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * MIB;
const MAX_PAGE_BYTES = 25 * MIB;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Reading a local file for the caller is for threads that read files without asking. */
const requireFullAccess = Effect.fn("CardAttachments.requireFullAccess")(function* (what: string) {
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Only full-access threads may attach a local ${what}; pass an html_render attachmentId or text instead.`,
    });
  }
});

/** Checks an attachment and stores its local file. An html_render page is used by its id. */
export const resolveCardAttachment = Effect.fn("CardAttachments.resolve")(function* (
  threadId: ThreadId,
  input: CardAttachmentInput,
) {
  const problem = checkCardAttachment(input);
  if (problem !== undefined) return yield* invalid(problem);
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;

  const readLocal = Effect.fn("CardAttachments.readLocal")(function* (
    path: string,
    maxBytes: number,
  ) {
    const info = yield* fileSystem
      .stat(path)
      .pipe(Effect.mapError(() => invalid(`Can't read ${path}.`)));
    if (info.type !== "File") return yield* invalid(`${path} is not a file.`);
    if (Number(info.size) > maxBytes) {
      return yield* invalid(`${path} is over ${maxBytes / MIB} MiB.`);
    }
    return yield* fileSystem
      .readFile(path)
      .pipe(Effect.mapError(() => invalid(`Can't read ${path}.`)));
  });

  const store = Effect.fn("CardAttachments.store")(function* (
    extension: string | undefined,
    fileExtension: string,
    bytes: Uint8Array,
  ) {
    const attachmentId = createAttachmentId(threadId, extension);
    const filePath =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${attachmentId}${fileExtension}`,
          });
    if (attachmentId === null || filePath === null) {
      return yield* invalid("This thread can't store attachments.");
    }
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFile(filePath, bytes)),
      Effect.tapError((cause) => Effect.logWarning("Couldn't store a card attachment", cause)),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Couldn't store the card's attachment.",
          }),
      ),
    );
    return attachmentId;
  });

  let page: string | undefined;
  if (input.page !== undefined && isPageAttachmentId(input.page)) {
    const found = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: input.page,
    });
    if (found === null) return yield* invalid(`No html_render page ${input.page}.`);
    page = input.page;
  } else if (input.page !== undefined) {
    yield* requireFullAccess("page");
    const html = new TextDecoder().decode(yield* readLocal(input.page, MAX_PAGE_BYTES));
    const htmlRender = yield* HtmlRender.HtmlRender;
    // The same preparation html_render gives a page: theme bootstrap and local images inlined.
    const prepared = yield* htmlRender
      .prepare(html, true)
      .pipe(Effect.mapError((error) => invalid(error.message)));
    page = yield* store("html", ".html", new TextEncoder().encode(prepared));
  }

  let image: string | undefined;
  if (input.image !== undefined) {
    yield* requireFullAccess("image");
    const bytes = yield* readLocal(input.image, MAX_IMAGE_BYTES);
    image = yield* store(undefined, NodePath.extname(input.image).toLowerCase(), bytes);
  }

  const localName = input.page ?? input.image;
  const title =
    input.title ??
    (localName !== undefined && NodePath.isAbsolute(localName)
      ? NodePath.basename(localName)
      : undefined);
  return {
    ...(title === undefined ? {} : { title: fitText(title, CARD_ATTACHMENT_LIMITS.title) }),
    ...(page === undefined ? {} : { page }),
    ...(image === undefined ? {} : { image }),
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(input.open === undefined || input.open.length === 0
      ? {}
      : { open: input.open.map((link) => ({ target: link.target, label: openLabel(link) })) }),
  } satisfies CardAttachment;
});
