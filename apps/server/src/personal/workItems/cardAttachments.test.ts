// oxlint-disable effecttsgo/node-builtin-import -- the test writes fixture files and reads them back.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, type RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as HtmlRender from "../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { attachmentFallback, checkCardAttachment, openLabel } from "./cardAttachments.ts";
import { resolveCardAttachment } from "./resolveCardAttachment.ts";
import { WorkItemDecisionInput, WorkItemDecisionToolInput } from "./schemas.ts";

const decodeToolInput = Schema.decodeUnknownSync(WorkItemDecisionToolInput);
const decodeCardInput = Schema.decodeUnknownSync(WorkItemDecisionInput);

it("takes an attachment on the tool and on the card", () => {
  const input = decodeToolInput({
    item: "W3",
    needs: "input",
    question: "Post this?",
    recommendation: "Yes.",
    attachment: {
      text: "Line one\n\n  indented, kept",
      title: "LinkedIn post",
      open: [{ target: "https://example.com/draft" }],
    },
  });
  assert.equal(input.attachment?.text, "Line one\n\n  indented, kept");
  const card = decodeCardInput({
    item: "W3",
    question: "Post this?",
    recommendation: "Yes.",
    attachment: {
      page: "thread-1-0f2c4d4e-8c1b-4b55-9d6c-35a1a2a1c0de-html",
      open: [{ target: "https://example.com", label: "Example" }],
    },
  });
  assert.equal(card.attachment?.page, "thread-1-0f2c4d4e-8c1b-4b55-9d6c-35a1a2a1c0de-html");
  assert.throws(() =>
    decodeToolInput({
      item: "W3",
      needs: "review",
      question: "Q",
      recommendation: "R",
      attachment: { open: [{}] },
    }),
  );
});

it("checks an attachment and says what to fix", () => {
  assert.isUndefined(checkCardAttachment({ text: "Exact words" }));
  assert.isUndefined(checkCardAttachment({ open: [{ target: "/Users/sam/notes/plan.md" }] }));
  assert.isUndefined(
    checkCardAttachment({ page: "thread-1-0f2c4d4e-8c1b-4b55-9d6c-35a1a2a1c0de-html" }),
  );
  assert.isUndefined(checkCardAttachment({ page: "/tmp/chart.html", image: undefined }));
  assert.include(checkCardAttachment({}), "page, image, text or open");
  assert.include(checkCardAttachment({ text: "a", image: "/tmp/a.png" }), "one of page");
  assert.include(checkCardAttachment({ text: "  " }), "empty");
  assert.include(checkCardAttachment({ text: "x".repeat(100_001) }), "100001 characters");
  assert.include(checkCardAttachment({ page: "chart.html" }), "absolute .html");
  assert.include(checkCardAttachment({ page: "/tmp/chart.pdf" }), "absolute .html");
  assert.include(checkCardAttachment({ image: "shot.png" }), "absolute file path");
  assert.include(checkCardAttachment({ image: "/tmp/shot.svg" }), ".png");
  assert.include(
    checkCardAttachment({
      open: Array.from({ length: 7 }, (_, index) => ({ target: `https://e.com/${index}` })),
    }),
    "at most 6",
  );
  assert.include(checkCardAttachment({ open: [{ target: "notes.md" }] }), '"notes.md"');
});

it("labels Open links by host or file name unless given one", () => {
  assert.equal(openLabel({ target: "https://www.example.com/dns" }), "example.com");
  assert.equal(openLabel({ target: "/Users/sam/My notes/plan.md" }), "plan.md");
  assert.equal(openLabel({ target: "https://example.com", label: "DNS records" }), "DNS records");
});

it("copies the attachment into the question as markdown a question-only client can show", () => {
  assert.equal(attachmentFallback(undefined), "");
  const text = "Ship it.\n```js\nlet x\n```\n#hashtag";
  const fallback = attachmentFallback({
    title: "Post",
    text,
    open: [{ target: "/Users/sam/My notes/plan.md", label: "Plan" }],
  });
  // A fence longer than any in the text keeps it verbatim, and a path with spaces stays a link.
  assert.equal(
    fallback,
    `\n\n---\n\n**Post**\n\n\`\`\`\`text\n${text}\n\`\`\`\`\n\n- [Plan](/Users/sam/My%20notes/plan.md)`,
  );
  assert.include(attachmentFallback({ page: "x-html", title: "Chart" }), "**Page: Chart**");
  assert.include(attachmentFallback({ image: "x" }), "**Image: attached image**");
});

const threadId = ThreadId.make("thread:cards");

const layerFor = (runtimeMode: RuntimeMode, baseDir: string) =>
  Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:cards"),
      requestNamespace: "provider:cards",
      thread: {
        threadId,
        providerSessionId: "provider:cards",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id, { runtimeMode })),
    }),
    Layer.mock(HtmlRender.HtmlRender)({
      prepare: (html) => Effect.succeed(`<!-- prepared -->${html}`),
    }),
    ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(NodeServices.layer)),
    NodeServices.layer,
  );

const withDir = <A, E>(
  run: (dir: string) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
  runtimeMode: RuntimeMode = "full-access",
) =>
  Effect.suspend(() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(process.cwd(), ".card-attachments-"));
    return run(dir).pipe(
      Effect.provide(layerFor(runtimeMode, NodePath.join(dir, "home"))),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

it.effect("copies a local page and image into the thread's attachments", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const pagePath = NodePath.join(dir, "Chart.html");
      const imagePath = NodePath.join(dir, "Graph.PNG");
      NodeFS.writeFileSync(pagePath, "<p>chart</p>");
      NodeFS.writeFileSync(imagePath, new Uint8Array([137, 80, 78, 71]));
      const config = yield* ServerConfig.ServerConfig;

      const page = yield* resolveCardAttachment(threadId, {
        page: pagePath,
        open: [{ target: "https://example.com/dns" }],
      });
      assert.equal(page.title, "Chart.html");
      assert.match(page.page!, /^thread-cards-[0-9a-f-]{36}-html$/u);
      assert.deepEqual(page.open, [{ target: "https://example.com/dns", label: "example.com" }]);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${page.page}.html`), "utf8"),
        "<!-- prepared --><p>chart</p>",
      );

      const image = yield* resolveCardAttachment(threadId, { image: imagePath, title: "Graph" });
      assert.equal(image.title, "Graph");
      assert.deepEqual(
        [...NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${image.image}.png`))],
        [137, 80, 78, 71],
      );

      // An html_render page is used by its id, once it exists.
      const missing = yield* Effect.flip(
        resolveCardAttachment(threadId, {
          page: "thread-cards-0f2c4d4e-8c1b-4b55-9d6c-35a1a2a1c0de-html",
        }),
      );
      assert.include(missing.message, "No html_render page");
      const reused = yield* resolveCardAttachment(threadId, { page: page.page! });
      assert.equal(reused.page, page.page);
      assert.isUndefined(reused.title);

      const gone = yield* Effect.flip(
        resolveCardAttachment(threadId, { image: NodePath.join(dir, "gone.png") }),
      );
      assert.include(gone.message, "Can't read");
      const text = yield* resolveCardAttachment(threadId, { text: "Exact words" });
      assert.deepEqual(text, { text: "Exact words" });
    }),
  ),
);

it.effect("leaves local files to full-access threads", () =>
  withDir(
    (dir) =>
      Effect.gen(function* () {
        const imagePath = NodePath.join(dir, "graph.png");
        NodeFS.writeFileSync(imagePath, new Uint8Array([1]));
        const refused = yield* Effect.flip(resolveCardAttachment(threadId, { image: imagePath }));
        assert.equal(refused.code, "capability_denied");
        assert.deepEqual(yield* resolveCardAttachment(threadId, { text: "Fine" }), {
          text: "Fine",
        });
      }),
    "approval-required",
  ),
);
