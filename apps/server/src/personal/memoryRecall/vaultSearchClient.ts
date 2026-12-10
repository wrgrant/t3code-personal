import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { isExcluded, type ThreadSearchHit, type VaultSearchHit } from "./recall.ts";

/**
 * The vault-search daemon (`~/Code/vault-search`, runbook `runbooks/vault-search.md` in the
 * vault), loopback only. First-message recall and the `vault_search` agent tool both call it here,
 * with the same exclusions.
 */
export const DEFAULT_VAULT_SEARCH_URL = "http://127.0.0.1:8096";

export const vaultSearchUrl = () =>
  process.env.T3_PERSONAL_VAULT_SEARCH_URL?.trim() || DEFAULT_VAULT_SEARCH_URL;

const NoteHit = Schema.Struct({
  path: Schema.String,
  cosine: Schema.NullOr(Schema.Number),
  text: Schema.String,
  score: Schema.optional(Schema.NullOr(Schema.Number)),
});
const NotesResponse = Schema.Struct({ results: Schema.Array(NoteHit) });
const ThreadHit = Schema.Struct({
  thread_id: Schema.String,
  title: Schema.String,
  project: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  subagent: Schema.optional(Schema.Boolean),
  archived: Schema.optional(Schema.Boolean),
  t3_link: Schema.optional(Schema.NullOr(Schema.String)),
  cosine: Schema.NullOr(Schema.Number),
  score: Schema.optional(Schema.NullOr(Schema.Number)),
  snippet: Schema.optional(Schema.NullOr(Schema.String)),
});
const ThreadsResponse = Schema.Struct({ results: Schema.Array(ThreadHit) });
const StatusResponse = Schema.Struct({ vault: Schema.String });

export type NoteSearchHit = typeof NoteHit.Type & VaultSearchHit;
export type ThreadSearchResult = typeof ThreadHit.Type & ThreadSearchHit;

export class VaultSearchUnavailable extends Schema.TaggedError<VaultSearchUnavailable>()(
  "VaultSearchUnavailable",
  { message: Schema.String },
) {}

const getJson = <S extends Schema.Top>(
  http: HttpClient.HttpClient,
  schema: S,
  url: string,
  params: Record<string, string | undefined>,
) =>
  http
    .execute(
      HttpClientRequest.get(url, {
        urlParams: Object.fromEntries(
          Object.entries(params).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, value]],
          ),
        ),
      }),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.mapError(
        (cause) =>
          new VaultSearchUnavailable({
            message: `vault-search could not answer: ${String(cause)}`.slice(0, 300),
          }),
      ),
    );

export interface VaultSearchClient {
  readonly vaultRoot: Effect.Effect<string, VaultSearchUnavailable>;
  /** Ranked note hits, the index and dream logs left out. `path` is a vault-relative prefix. */
  readonly notes: (input: {
    readonly query: string;
    readonly path?: string | undefined;
    readonly k: number;
  }) => Effect.Effect<ReadonlyArray<NoteSearchHit>, VaultSearchUnavailable>;
  readonly threads: (input: {
    readonly query: string;
    readonly k: number;
    readonly days: number;
  }) => Effect.Effect<ReadonlyArray<ThreadSearchResult>, VaultSearchUnavailable>;
}

export const makeVaultSearchClient = (
  http: HttpClient.HttpClient,
  baseUrl: string = vaultSearchUrl(),
): VaultSearchClient => ({
  vaultRoot: getJson(http, StatusResponse, `${baseUrl}/status`, {}).pipe(
    Effect.map((status) => status.vault),
  ),
  notes: ({ query, path, k }) =>
    getJson(http, NotesResponse, `${baseUrl}/search`, {
      q: query,
      path,
      k: String(k),
      per_file: "1",
    }).pipe(Effect.map((response) => response.results.filter((hit) => !isExcluded(hit.path)))),
  threads: ({ query, k, days }) =>
    getJson(http, ThreadsResponse, `${baseUrl}/threads`, {
      q: query,
      k: String(k),
      days: String(days),
    }).pipe(Effect.map((response) => response.results)),
});
