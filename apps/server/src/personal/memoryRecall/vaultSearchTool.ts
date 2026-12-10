import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as MemoryRecall from "./MemoryRecall.ts";
import { describedTitle } from "./noteTitles.ts";
import { THREAD_DAYS, titleOf } from "./recall.ts";

export const VAULT_SEARCH_NAME = "vault_search";
const SNIPPET_CHARS = 300;
const DEFAULT_K = 8;

const VaultSearchTool = Tool.make(VAULT_SEARCH_NAME, {
  description:
    'Search the user\'s vault notes by meaning, or their T3 threads with mode "threads". Use it before starting work on a topic, before writing a memory or creating a note or project (find the one that exists first), and when the conversation moves to a new topic.',
  parameters: Schema.Struct({
    query: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(["notes", "threads"])),
    path: Schema.optionalKey(
      Schema.String.annotate({ description: "Vault folder prefix, e.g. memory/" }),
    ),
    k: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25 }))),
  }),
  success: Schema.Struct({
    hits: Schema.Array(
      Schema.Struct({
        title: Schema.String,
        path: Schema.optionalKey(Schema.String),
        link: Schema.optionalKey(Schema.String),
        updated: Schema.optionalKey(Schema.String),
        snippet: Schema.String,
        score: Schema.Number,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools; the description says when to search, so keep it loaded.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const VaultSearchToolkit = Toolkit.make(VaultSearchTool);

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const snippet = (text: string | null | undefined) =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS);
const round = (value: number) => Math.round(value * 1000) / 1000;

export const handlers = McpToolAccess.toLayer(VaultSearchToolkit, {
  vault_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const client = MemoryRecall.currentClient();
      if (client === undefined) {
        return yield* unavailable("Vault search isn't running in this T3 server.");
      }
      const k = input.k ?? DEFAULT_K;
      if (input.mode === "threads") {
        const threads = yield* client.threads({ query: input.query, k, days: THREAD_DAYS });
        return {
          hits: threads.map((hit) => ({
            title: hit.title,
            ...(hit.t3_link ? { link: hit.t3_link } : {}),
            ...(hit.updated_at ? { updated: hit.updated_at } : {}),
            snippet: snippet(hit.snippet),
            score: round(hit.cosine ?? hit.score ?? 0),
          })),
        };
      }
      const [root, notes] = yield* Effect.all(
        [client.vaultRoot, client.notes({ query: input.query, path: input.path, k })],
        { concurrency: "unbounded" },
      );
      return {
        hits: notes.map((hit) => {
          const path = `${root.replace(/\/$/, "")}/${hit.path}`;
          return {
            title: describedTitle(path, titleOf(hit)),
            path,
            snippet: snippet(hit.text),
            score: round(hit.cosine ?? hit.score ?? 0),
          };
        }),
      };
    }).pipe(
      Effect.catchTags({
        VaultSearchUnavailable: (cause) =>
          Effect.fail(
            unavailable(`vault-search isn't answering (${cause.message}). Use rg on the vault.`),
          ),
      }),
    ),
  ),
});
