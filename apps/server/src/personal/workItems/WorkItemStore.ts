import * as NodeSqlite from "node:sqlite";

import { OPTION_INTENTS, type OptionIntent, WORK_ITEM_NEEDS, type WorkItemNeeds } from "./needs.ts";

export { WORK_ITEM_NEEDS, type WorkItemNeeds };

/** A card option as stored: its label and, on cards raised with one, what clicking it means. */
export interface CardOption {
  readonly label: string;
  readonly intent?: OptionIntent | undefined;
}

/**
 * Work items live in their own SQLite file beside T3's state, never in `statev2.sqlite`, so
 * upstream migrations and a rollback to Nightly never see them.
 */

export const WORK_ITEM_STATUSES = [
  "worker on it",
  "waiting on William",
  "blocked",
  "done",
  "dropped",
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const WAITING: WorkItemStatus = "waiting on William";

const CLOSED: ReadonlySet<WorkItemStatus> = new Set(["done", "dropped"]);
export const isOpenStatus = (status: WorkItemStatus): boolean => !CLOSED.has(status);

/**
 * What a blocked item waits on (`blockedOn`). The server resolves `item` (that item done), `card`
 * (that item's card answered) and `pr` (that pull request merged) itself and wakes the owner once
 * every one is resolved; `date` resolves at its time; `event` is free text the owner checks at
 * `wakeAt`.
 */
export const DEPENDENCY_KINDS = ["item", "card", "pr", "date", "event", "person"] as const;
export type DependencyKind = (typeof DEPENDENCY_KINDS)[number];

export interface Dependency {
  readonly kind: DependencyKind;
  /** An item id (item, card), a pull request URL (pr), an ISO time (date) or a description. */
  readonly ref: string;
  /** What the wait should bring, such as "a secure upload link" (`person` and `event`). */
  readonly expect?: string | undefined;
  /** Epoch ms when the server saw it resolve. */
  readonly resolvedAt?: number | undefined;
}

/** Kinds the server watches and resolves on its own. */
export const TRACKED_KINDS: ReadonlySet<DependencyKind> = new Set(["item", "card", "pr", "date"]);

/** Where an item sits in William's vault: references only; the vault keeps the meaning. */
export const VAULT_REF_KINDS = ["project", "area", "goal"] as const;
export type VaultRefKind = (typeof VAULT_REF_KINDS)[number];

export interface VaultRef {
  readonly kind: VaultRefKind;
  /** A vault path (`! GTD/z - projects/….md`) or a gtd-id (`p-jrcdnk`). */
  readonly ref: string;
}

export type NextAction =
  | { readonly text: string }
  | { readonly item: string }
  | { readonly title: true };

export interface WorkItemLinks {
  readonly prUrl?: string | undefined;
  readonly workerThreadId?: string | undefined;
  readonly urls?: ReadonlyArray<string> | undefined;
  /** The dropped (paused) item this one picks back up. */
  readonly resumes?: string | undefined;
}

export interface WorkItem {
  readonly id: string;
  /** Short per-thread ref, such as `W3`. */
  readonly ref: string;
  readonly ownerThreadId: string;
  /** A thread id, or `william`. */
  readonly requester: string;
  readonly title: string;
  readonly status: WorkItemStatus;
  /** Set only while the status is `waiting on William`, by the card that asks him. */
  readonly needs: WorkItemNeeds | null;
  /** When William's answer is due, as the asker gave it (an ISO date); only while waiting. */
  readonly due: string | null;
  readonly links: WorkItemLinks;
  readonly note: string | null;
  /** The item's own deadline (an ISO date), kept apart from `wakeAt` (the next check) and `due`. */
  readonly deadline: string | null;
  /** What a `blocked` item waits on; empty for any other status and for items blocked before it. */
  readonly blockedOn: ReadonlyArray<Dependency>;
  /** Epoch ms. */
  readonly wakeAt: number | null;
  /** William's latest answer to a card on this item, in his words, and when (epoch ms). */
  readonly answer: WorkItemAnswer | null;
  /**
   * The owner's next concrete step: its words, `{ item }` for another item that is that step, or
   * `{ title: true }` when the item's own title already says it.
   */
  readonly nextAction: NextAction | null;
  /** The vault project, area or goal it serves; empty when unlinked. */
  readonly vaultRefs: ReadonlyArray<VaultRef>;
  /** The requester's id for the request that made it: a retry with the same id finds this item. */
  readonly eventId: string | null;
  /** When the owner first acted on an assignment (a worker, a wait, a card, a close); epoch ms. */
  readonly takenUpAt: number | null;
  /** What came of it, as its owner closed it: on a drop, why. */
  readonly result: WorkItemResult | null;
  /** Made under the proof rule: an agent closing it as done says what it proved (W88). */
  readonly proofRequired: boolean;
  readonly wakeVersion: number;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * How far a close is proven: `verified` (checked by a test or observation), `built`, `staged`,
 * `live` (seen running in release), or `acknowledged` (nothing to prove, such as a reply sent).
 */
export const PROOF_SCOPES = ["verified", "built", "staged", "live", "acknowledged"] as const;
export type ProofScope = (typeof PROOF_SCOPES)[number];

export interface WorkItemResult {
  readonly text: string;
  readonly proven?: ProofScope | undefined;
  /** The checkable observation or existing artifact: a test run, a receipt, a path, a URL. */
  readonly evidence?: string | undefined;
}

export interface WorkItemAnswer {
  readonly text: string;
  readonly at: number;
}

export interface WorkItemInput {
  readonly ownerThreadId: string;
  readonly requester: string;
  readonly title: string;
  readonly status?: WorkItemStatus | undefined;
  readonly needs?: WorkItemNeeds | undefined;
  readonly due?: string | undefined;
  readonly links?: WorkItemLinks | undefined;
  readonly note?: string | undefined;
  readonly blockedOn?: ReadonlyArray<Dependency> | undefined;
  readonly deadline?: string | undefined;
  readonly wakeAt?: number | undefined;
  readonly eventId?: string | undefined;
  readonly vaultRefs?: ReadonlyArray<VaultRef> | undefined;
  readonly nextAction?: NextAction | undefined;
}

export interface WorkItemPatch {
  readonly title?: string | undefined;
  readonly status?: WorkItemStatus | undefined;
  /** Kept while the item stays waiting on William; leaving that status clears it. */
  readonly needs?: WorkItemNeeds | undefined;
  /** Kept while the item stays waiting on William; `null` clears it, as leaving that status does. */
  readonly due?: string | null | undefined;
  /** Merged into the existing links. */
  readonly links?: WorkItemLinks | undefined;
  /** `null` clears it. */
  readonly note?: string | null | undefined;
  /** `null` clears it. */
  readonly deadline?: string | null | undefined;
  /** Replaces the list; kept only while the item stays `blocked`. */
  readonly blockedOn?: ReadonlyArray<Dependency> | undefined;
  /** `null` clears it. */
  readonly wakeAt?: number | null | undefined;
  /** William's answer to the item's card (`rules.ts` `settleAnswer`). */
  readonly answer?: WorkItemAnswer | undefined;
  /** `null` clears it. */
  readonly nextAction?: NextAction | null | undefined;
  /** Replaces the list; empty unlinks it. */
  readonly vaultRefs?: ReadonlyArray<VaultRef> | undefined;
  /** What came of it; `null` clears it. */
  readonly result?: WorkItemResult | null | undefined;
}

/**
 * A decision card's lifecycle. `open` is on William's screen; every other state is final until the
 * same item revision is asked again, which reopens it. `dismissed` is William closing it unanswered.
 */
export const CARD_STATES = [
  "open",
  "answered",
  "dismissed",
  "withdrawn",
  "superseded",
  "expired",
] as const;
export type CardState = (typeof CARD_STATES)[number];
/** States that close a card without an answer on the asker's side: a late click is refused. */
export const WITHDRAWN_STATES: ReadonlySet<CardState> = new Set([
  "withdrawn",
  "superseded",
  "expired",
]);

export interface CardEvent {
  readonly at: number;
  readonly event: string;
  readonly reason?: string;
}

export interface DecisionCard {
  /** `decision:<item id>:<revision>`, the card's runtime request id. */
  readonly requestId: string;
  readonly itemId: string;
  readonly threadId: string;
  readonly revision: number;
  readonly question: string;
  readonly state: CardState;
  readonly reason: string | null;
  readonly raisedAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
  readonly closedAt: number | null;
  /** Closed here, but the thread's card is still up: the server's wake check takes it down. */
  readonly pendingClose: boolean;
  readonly history: ReadonlyArray<CardEvent>;
  /** The page, image, text or links shown inside the card (`cardAttachments.ts`), as JSON. */
  readonly attachment: unknown;
  /** The card's options in order, with their intents; empty on a card stored before options were. */
  readonly options: ReadonlyArray<CardOption>;
}

export interface CardRaise {
  readonly requestId: string;
  readonly itemId: string;
  readonly threadId: string;
  readonly revision: number;
  readonly question: string;
  readonly expiresAt?: number | undefined;
  readonly attachment?: unknown;
  readonly options?: ReadonlyArray<CardOption> | undefined;
}

interface CardRow {
  readonly request_id: string;
  readonly item_id: string;
  readonly thread_id: string;
  readonly revision: number;
  readonly question: string;
  readonly state: string;
  readonly reason: string | null;
  readonly raised_at: number;
  readonly updated_at: number;
  readonly expires_at: number | null;
  readonly closed_at: number | null;
  readonly pending_close: number;
  readonly history: string;
  readonly attachment: string | null;
  readonly options: string | null;
}

const toCardOptions = (json: string | null): ReadonlyArray<CardOption> => {
  try {
    const parsed = json === null ? [] : (JSON.parse(json) as unknown);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((option: { label?: unknown; intent?: unknown }) =>
      typeof option?.label !== "string"
        ? []
        : [
            (OPTION_INTENTS as ReadonlyArray<unknown>).includes(option.intent)
              ? { label: option.label, intent: option.intent as OptionIntent }
              : { label: option.label },
          ],
    );
  } catch {
    return [];
  }
};

const toCard = (row: CardRow): DecisionCard => ({
  requestId: row.request_id,
  itemId: row.item_id,
  threadId: row.thread_id,
  revision: row.revision,
  question: row.question,
  state: (CARD_STATES as ReadonlyArray<string>).includes(row.state)
    ? (row.state as CardState)
    : "open",
  reason: row.reason,
  raisedAt: row.raised_at,
  updatedAt: row.updated_at,
  expiresAt: row.expires_at,
  closedAt: row.closed_at,
  pendingClose: row.pending_close === 1,
  attachment: (() => {
    try {
      return row.attachment === null ? undefined : (JSON.parse(row.attachment) as unknown);
    } catch {
      return undefined;
    }
  })(),
  options: toCardOptions(row.options),
  history: (() => {
    try {
      const parsed = JSON.parse(row.history) as Array<CardEvent & { reason?: string | null }>;
      return Array.isArray(parsed)
        ? parsed.map(({ reason, ...event }) => (reason == null ? event : { ...event, reason }))
        : [];
    } catch {
      return [];
    }
  })(),
});

/** A card history event: William answered the card after a newer one replaced it. */
export const LATE_ANSWER = "late answer";

const APPEND_HISTORY = `history = json_insert(history, '$[#]', json_object('at', CAST(? AS INTEGER), 'event', ?, 'reason', ?))`;

/** An outside scheduler's word that it will wake a thread at `at` (`bin/t3-items next-wake`). */
export interface ReportedWake {
  readonly threadId: string;
  /** Who reported it, such as `ea-jobs`; one row per thread and source. */
  readonly source: string;
  /** Epoch ms. */
  readonly at: number;
  readonly label: string | null;
  readonly updatedAt: number;
}

/** An agent note held for a digest (`routine`) or filed without a turn (`fyi`). */
export interface AgentNote {
  readonly eventId: string;
  readonly threadId: string;
  readonly senderThreadId: string | null;
  readonly class: "routine" | "fyi";
  readonly text: string;
  readonly createdAt: number;
  /** The message whose turn carried the note; null while it waits, and always for FYI. */
  readonly deliveredMessageId?: string | null;
  /** Who sent a note from outside any thread, as `t3 thread send --author` named it. */
  readonly senderLabel?: string | null;
  /** When the note was raised to now because its work item became urgent (`promotion.ts`). */
  readonly promotedAt?: number | null;
}

interface NoteRow {
  readonly event_id: string;
  readonly thread_id: string;
  readonly sender_thread_id: string | null;
  readonly class: string;
  readonly text: string;
  readonly created_at: number;
  readonly delivered_message_id: string | null;
  readonly sender_label: string | null;
  readonly promoted_at: number | null;
}

const toNote = (row: NoteRow): AgentNote => ({
  eventId: row.event_id,
  threadId: row.thread_id,
  senderThreadId: row.sender_thread_id,
  class: row.class === "fyi" ? "fyi" : "routine",
  text: row.text,
  createdAt: row.created_at,
  deliveredMessageId: row.delivered_message_id ?? null,
  senderLabel: row.sender_label ?? null,
  promotedAt: row.promoted_at ?? null,
});

const NOTE_COLUMNS =
  "event_id, thread_id, sender_thread_id, class, text, created_at, delivered_message_id, sender_label, promoted_at";

export interface QueuedWake {
  readonly key: string;
  readonly threadId: string;
  readonly itemId: string;
  readonly batchId: string | null;
  /** JSON of a `WakeReason`. */
  readonly reason: string;
  readonly createdAt: number;
}

interface Row {
  readonly id: string;
  readonly owner_thread_id: string;
  readonly seq: number;
  readonly requester: string;
  readonly title: string;
  readonly status: string;
  readonly needs: string | null;
  readonly due: string | null;
  readonly links: string;
  readonly note: string | null;
  readonly blocked_on: string | null;
  readonly deadline: string | null;
  readonly wake_at: number | null;
  readonly answer: string | null;
  readonly answered_at: number | null;
  readonly result: string | null;
  readonly source_event: string | null;
  readonly taken_up_at: number | null;
  readonly proof_rule: number | null;
  readonly vault_refs: string | null;
  readonly next_action: string | null;
  readonly wake_version: number;
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  owner_thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  requester TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  needs TEXT,
  due TEXT,
  links TEXT NOT NULL DEFAULT '{}',
  note TEXT,
  wake_at INTEGER,
  wake_version INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_thread_id, seq)
);
CREATE INDEX IF NOT EXISTS work_items_wake ON work_items (wake_at) WHERE wake_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS wake_outbox (
  key TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  batch_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_messages (
  message_id TEXT PRIMARY KEY,
  items TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_marks (
  thread_id TEXT PRIMARY KEY,
  last_block_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS decision_cards (
  request_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  question TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  raised_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  closed_at INTEGER,
  pending_close INTEGER NOT NULL DEFAULT 0,
  history TEXT NOT NULL DEFAULT '[]',
  attachment TEXT,
  options TEXT
);
CREATE INDEX IF NOT EXISTS decision_cards_item ON decision_cards (item_id, state);
CREATE TABLE IF NOT EXISTS next_wakes (
  thread_id TEXT NOT NULL,
  source TEXT NOT NULL,
  at INTEGER NOT NULL,
  label TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, source)
);
CREATE TABLE IF NOT EXISTS agent_notes (
  event_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  sender_thread_id TEXT,
  class TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_notes_thread ON agent_notes (thread_id, created_at);
CREATE TABLE IF NOT EXISTS message_authors (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS message_authors_thread ON message_authors (thread_id, created_at);
CREATE TABLE IF NOT EXISTS item_signals (
  item_id TEXT NOT NULL,
  signal TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (item_id, signal)
);
`;

const REF_PATTERN = /^w(\d+)$/iu;

const toLinks = (raw: string): WorkItemLinks => {
  try {
    const parsed = JSON.parse(raw) as WorkItemLinks;
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
};

const compactLinks = (links: WorkItemLinks): WorkItemLinks => ({
  ...(links.prUrl ? { prUrl: links.prUrl } : {}),
  ...(links.workerThreadId ? { workerThreadId: links.workerThreadId } : {}),
  ...(links.urls && links.urls.length > 0 ? { urls: [...new Set(links.urls)] } : {}),
  ...(links.resumes ? { resumes: links.resumes } : {}),
});

const toDependencies = (raw: string | null): ReadonlyArray<Dependency> => {
  if (raw === null || raw === undefined) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(
      (dep: { kind?: unknown; ref?: unknown; expect?: unknown; resolvedAt?: unknown }) =>
        (DEPENDENCY_KINDS as ReadonlyArray<unknown>).includes(dep?.kind) &&
        typeof dep.ref === "string"
          ? [
              {
                kind: dep.kind as DependencyKind,
                ref: dep.ref,
                ...(typeof dep.expect === "string" ? { expect: dep.expect } : {}),
                ...(typeof dep.resolvedAt === "number" ? { resolvedAt: dep.resolvedAt } : {}),
              },
            ]
          : [],
    );
  } catch {
    return [];
  }
};

const dependenciesJson = (deps: ReadonlyArray<Dependency> | undefined) =>
  deps === undefined || deps.length === 0 ? null : JSON.stringify(deps);

const toVaultRefs = (raw: string | null | undefined): ReadonlyArray<VaultRef> => {
  if (raw === null || raw === undefined) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.flatMap((entry: { kind?: unknown; ref?: unknown }) =>
          (VAULT_REF_KINDS as ReadonlyArray<unknown>).includes(entry?.kind) &&
          typeof entry.ref === "string"
            ? [{ kind: entry.kind as VaultRefKind, ref: entry.ref }]
            : [],
        )
      : [];
  } catch {
    return [];
  }
};

const toNextAction = (raw: string | null | undefined): NextAction | null => {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; item?: unknown; title?: unknown };
    if (typeof parsed?.text === "string") return { text: parsed.text };
    if (typeof parsed?.item === "string") return { item: parsed.item };
    return parsed?.title === true ? { title: true } : null;
  } catch {
    return null;
  }
};

const vaultRefsJson = (refs: ReadonlyArray<VaultRef> | undefined) =>
  refs === undefined || refs.length === 0 ? null : JSON.stringify(refs);

const toResult = (raw: string | null | undefined): WorkItemResult | null => {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; proven?: unknown; evidence?: unknown };
    if (typeof parsed?.text !== "string") return null;
    return {
      text: parsed.text,
      ...((PROOF_SCOPES as ReadonlyArray<unknown>).includes(parsed.proven)
        ? { proven: parsed.proven as ProofScope }
        : {}),
      ...(typeof parsed.evidence === "string" ? { evidence: parsed.evidence } : {}),
    };
  } catch {
    return null;
  }
};

const toStatus = (raw: string): WorkItemStatus =>
  (WORK_ITEM_STATUSES as ReadonlyArray<string>).includes(raw)
    ? (raw as WorkItemStatus)
    : "worker on it";

const toItem = (row: Row): WorkItem => ({
  id: row.id,
  ref: `W${row.seq}`,
  ownerThreadId: row.owner_thread_id,
  requester: row.requester,
  title: row.title,
  status: toStatus(row.status),
  needs:
    toStatus(row.status) === WAITING &&
    (WORK_ITEM_NEEDS as ReadonlyArray<string | null>).includes(row.needs)
      ? (row.needs as WorkItemNeeds)
      : null,
  due: toStatus(row.status) === WAITING ? row.due : null,
  links: toLinks(row.links),
  note: row.note,
  deadline: row.deadline ?? null,
  blockedOn: toStatus(row.status) === "blocked" ? toDependencies(row.blocked_on) : [],
  wakeAt: row.wake_at,
  answer:
    row.answer === null || row.answer === undefined
      ? null
      : { text: row.answer, at: row.answered_at ?? row.updated_at },
  vaultRefs: toVaultRefs(row.vault_refs),
  nextAction: toNextAction(row.next_action),
  eventId: row.source_event ?? null,
  takenUpAt: row.taken_up_at ?? null,
  result: toResult(row.result),
  proofRequired: row.proof_rule === 1,
  wakeVersion: row.wake_version,
  revision: row.revision,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class WorkItemStore {
  readonly #db: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;");
    this.transaction(() => {
      this.#db.exec(SCHEMA);
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('work_items') WHERE name = 'wake_version'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE work_items ADD COLUMN wake_version INTEGER NOT NULL DEFAULT 0");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('work_items') WHERE name = 'revision'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE work_items ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('wake_outbox') WHERE name = 'batch_id'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE wake_outbox ADD COLUMN batch_id TEXT");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('decision_cards') WHERE name = 'attachment'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE decision_cards ADD COLUMN attachment TEXT");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('decision_cards') WHERE name = 'options'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE decision_cards ADD COLUMN options TEXT");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('work_items') WHERE name = 'needs'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE work_items ADD COLUMN needs TEXT");
      }
      if (
        !this.#db.prepare("SELECT 1 FROM pragma_table_info('work_items') WHERE name = 'due'").get()
      ) {
        this.#db.exec("ALTER TABLE work_items ADD COLUMN due TEXT");
      }
      if (
        !this.#db
          .prepare("SELECT 1 FROM pragma_table_info('work_items') WHERE name = 'answer'")
          .get()
      ) {
        this.#db.exec("ALTER TABLE work_items ADD COLUMN answer TEXT");
        this.#db.exec("ALTER TABLE work_items ADD COLUMN answered_at INTEGER");
      }
      this.#addColumn("work_items", "blocked_on", "TEXT");
      this.#addColumn("work_items", "result", "TEXT");
      this.#addColumn("work_items", "deadline", "TEXT");
      this.#addColumn("work_items", "source_event", "TEXT");
      this.#addColumn("work_items", "taken_up_at", "INTEGER");
      // Rows from before the proof rule read 0 and close as they always did.
      this.#addColumn("work_items", "proof_rule", "INTEGER NOT NULL DEFAULT 0");
      this.#addColumn("work_items", "vault_refs", "TEXT");
      this.#addColumn("work_items", "next_action", "TEXT");
      this.#addColumn("agent_notes", "delivered_message_id", "TEXT");
      this.#addColumn("agent_notes", "sender_label", "TEXT");
      this.#addColumn("agent_notes", "promoted_at", "INTEGER");
      this.#db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS work_items_source_event ON work_items (requester, source_event) WHERE source_event IS NOT NULL",
      );
    });
  }

  /** Adds a nullable column a store from before it lacks; existing rows read it as empty. */
  #addColumn(table: string, column: string, type: string): void {
    if (
      !this.#db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)
    ) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  /** Runs `run` in one transaction; a nested call joins the open one. */
  transaction<A>(run: () => A): A {
    if (this.#db.isTransaction) return run();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  add(input: WorkItemInput, now: number): WorkItem {
    // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- a plain synchronous class, outside Effect.
    const id = `wi_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const next = this.#db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM work_items WHERE owner_thread_id = ?")
      .get(input.ownerThreadId) as { seq: number };
    this.#db
      .prepare(
        `INSERT INTO work_items
          (id, owner_thread_id, seq, requester, title, status, needs, due, links, note, blocked_on, deadline, wake_at, source_event, vault_refs, next_action, proof_rule, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.ownerThreadId,
        next.seq,
        input.requester,
        input.title.trim(),
        input.status ?? "worker on it",
        input.status === WAITING ? (input.needs ?? null) : null,
        input.status === WAITING ? (input.due ?? null) : null,
        JSON.stringify(compactLinks(input.links ?? {})),
        input.note ?? null,
        input.status === "blocked" ? dependenciesJson(input.blockedOn) : null,
        input.deadline ?? null,
        input.wakeAt ?? null,
        input.eventId ?? null,
        vaultRefsJson(input.vaultRefs),
        input.nextAction === undefined ? null : JSON.stringify(input.nextAction),
        now,
        now,
      );
    return this.get(id)!;
  }

  get(id: string): WorkItem | undefined {
    const row = this.#db.prepare("SELECT * FROM work_items WHERE id = ?").get(id) as
      | Row
      | undefined;
    return row === undefined ? undefined : toItem(row);
  }

  /** By id anywhere, or by ref (`W2`) within `ownerThreadId`. */
  find(idOrRef: string, ownerThreadId: string | undefined): WorkItem | undefined {
    const ref = REF_PATTERN.exec(idOrRef.trim());
    if (ref !== null) {
      if (ownerThreadId === undefined) return undefined;
      const row = this.#db
        .prepare("SELECT * FROM work_items WHERE owner_thread_id = ? AND seq = ?")
        .get(ownerThreadId, Number(ref[1])) as Row | undefined;
      return row === undefined ? undefined : toItem(row);
    }
    return this.get(idOrRef.trim());
  }

  update(id: string, patch: WorkItemPatch, now: number): WorkItem | undefined {
    const current = this.get(id);
    if (current === undefined) return undefined;
    const links =
      patch.links === undefined
        ? current.links
        : compactLinks({
            ...current.links,
            ...patch.links,
            urls: [...(current.links.urls ?? []), ...(patch.links.urls ?? [])],
          });
    const status = patch.status ?? current.status;
    this.#db
      .prepare(
        `UPDATE work_items SET title = ?, status = ?, needs = ?, due = ?, links = ?, note = ?, blocked_on = ?, deadline = ?, vault_refs = ?, next_action = ?, wake_at = ?,
           answer = ?, answered_at = ?, result = ?, wake_version = wake_version + ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title?.trim() || current.title,
        status,
        status === WAITING ? (patch.needs ?? current.needs) : null,
        status === WAITING ? (patch.due === undefined ? current.due : patch.due) : null,
        JSON.stringify(links),
        patch.note === undefined ? current.note : patch.note,
        status === "blocked" ? dependenciesJson(patch.blockedOn ?? current.blockedOn) : null,
        patch.deadline === undefined ? current.deadline : patch.deadline,
        vaultRefsJson(patch.vaultRefs ?? current.vaultRefs),
        (() => {
          const next = patch.nextAction === undefined ? current.nextAction : patch.nextAction;
          return next === null ? null : JSON.stringify(next);
        })(),
        patch.wakeAt === undefined ? current.wakeAt : patch.wakeAt,
        (patch.answer ?? current.answer)?.text ?? null,
        (patch.answer ?? current.answer)?.at ?? null,
        (() => {
          const result = patch.result === undefined ? current.result : patch.result;
          return result === null ? null : JSON.stringify(result);
        })(),
        patch.wakeAt === undefined ? 0 : 1,
        now,
        id,
      );
    if (isOpenStatus(current.status) && !isOpenStatus(status)) {
      // Closing an item withdraws its open card, whoever closed it.
      for (const card of this.openCards({ itemId: id })) {
        this.closeCard(card.requestId, "withdrawn", `item closed (${status})`, now, {
          pendingClose: true,
        });
      }
    }
    return this.get(id);
  }

  /** The item a requester's earlier request with this event id made, if any. */
  findByEvent(requester: string, eventId: string): WorkItem | undefined {
    const row = this.#db
      .prepare("SELECT * FROM work_items WHERE requester = ? AND source_event = ?")
      .get(requester, eventId) as Row | undefined;
    return row === undefined ? undefined : toItem(row);
  }

  /** The owner acted on the assignment; the first time counts. No new revision. */
  markTakenUp(id: string, now: number): void {
    this.#db
      .prepare("UPDATE work_items SET taken_up_at = ? WHERE id = ? AND taken_up_at IS NULL")
      .run(now, id);
  }

  /**
   * Records which dependencies the server saw resolve. Bookkeeping, not a change to the item: the
   * revision stays, so an open card on it stays current.
   */
  setBlockedOn(id: string, deps: ReadonlyArray<Dependency>): void {
    this.#db
      .prepare("UPDATE work_items SET blocked_on = ? WHERE id = ? AND status = 'blocked'")
      .run(dependenciesJson(deps), id);
  }

  card(requestId: string): DecisionCard | undefined {
    const row = this.#db
      .prepare("SELECT * FROM decision_cards WHERE request_id = ?")
      .get(requestId) as CardRow | undefined;
    return row === undefined ? undefined : toCard(row);
  }

  /** Open cards, oldest first, optionally for one thread or item. */
  openCards(filter?: { readonly threadId?: string; readonly itemId?: string }): DecisionCard[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM decision_cards WHERE state = 'open'
           AND (?1 IS NULL OR thread_id = ?1) AND (?2 IS NULL OR item_id = ?2)
         ORDER BY raised_at, request_id`,
      )
      .all(filter?.threadId ?? null, filter?.itemId ?? null) as unknown as CardRow[];
    return rows.map(toCard);
  }

  /**
   * Records a card the thread now shows: a new card, an amendment of the open card at the same
   * revision (new question, same card), or a closed card at that revision opened again.
   */
  raiseCard(input: CardRaise, now: number): "raised" | "amended" | "reopened" {
    const existing = this.card(input.requestId);
    // An amendment replaces the whole card, attachment and options included.
    const attachmentJson = input.attachment === undefined ? null : JSON.stringify(input.attachment);
    const optionsJson = JSON.stringify(input.options ?? []);
    if (existing === undefined) {
      this.#db
        .prepare(
          `INSERT INTO decision_cards
            (request_id, item_id, thread_id, revision, question, state, raised_at, updated_at,
             expires_at, attachment, options, history)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, json_array(json_object('at', CAST(? AS INTEGER), 'event', 'raised')))`,
        )
        .run(
          input.requestId,
          input.itemId,
          input.threadId,
          input.revision,
          input.question,
          now,
          now,
          input.expiresAt ?? null,
          attachmentJson,
          optionsJson,
          now,
        );
      return "raised";
    }
    const event = existing.state === "open" ? "amended" : "reopened";
    this.#db
      .prepare(
        `UPDATE decision_cards SET question = ?, state = 'open', reason = NULL, closed_at = NULL,
           pending_close = 0, updated_at = ?, expires_at = ?, attachment = ?, options = ?,
           ${APPEND_HISTORY}
         WHERE request_id = ?`,
      )
      .run(
        input.question,
        now,
        input.expiresAt ?? (event === "amended" ? existing.expiresAt : null),
        attachmentJson,
        optionsJson,
        now,
        event,
        null,
        input.requestId,
      );
    return event;
  }

  /**
   * Closes an open card as `state`. Only an open card closes this way; returns whether it did.
   * `pendingClose` marks a card whose thread still shows it, for the server to take down.
   */
  closeCard(
    requestId: string,
    state: Exclude<CardState, "open" | "answered" | "dismissed">,
    reason: string | null,
    now: number,
    options: { readonly pendingClose: boolean },
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE decision_cards SET state = ?, reason = ?, closed_at = ?, updated_at = ?,
           pending_close = ?, ${APPEND_HISTORY}
         WHERE request_id = ? AND state = 'open'`,
      )
      .run(state, reason, now, now, options.pendingClose ? 1 : 0, now, state, reason, requestId);
    return Number(result.changes) > 0;
  }

  /** The item's newest card, open or closed; undefined when it never had one. */
  latestCard(itemId: string): DecisionCard | undefined {
    const row = this.#db
      .prepare(
        "SELECT * FROM decision_cards WHERE item_id = ? ORDER BY revision DESC, updated_at DESC LIMIT 1",
      )
      .get(itemId) as CardRow | undefined;
    return row === undefined ? undefined : toCard(row);
  }

  /**
   * William answered or dismissed the card; a withdrawn card refuses it and is returned, else
   * undefined. `reason` goes on the history event. `pendingClose`: answered outside the thread
   * (the CLI), so the server takes the card down with `reason` as its row.
   */
  respondToCard(
    requestId: string,
    state: "answered" | "dismissed",
    now: number,
    reason: string | null = null,
    options?: { readonly pendingClose: boolean },
  ): DecisionCard | undefined {
    const card = this.card(requestId);
    if (card === undefined) return undefined;
    if (WITHDRAWN_STATES.has(card.state)) return card;
    if (card.state === state) return undefined;
    const pendingClose = options?.pendingClose === true ? 1 : 0;
    this.#db
      .prepare(
        `UPDATE decision_cards SET state = ?, closed_at = ?, updated_at = ?, pending_close = ?,
           reason = CASE WHEN ? = 1 THEN ? ELSE reason END, ${APPEND_HISTORY}
         WHERE request_id = ?`,
      )
      .run(state, now, now, pendingClose, pendingClose, reason, now, state, reason, requestId);
    return undefined;
  }

  /**
   * Notes an answer to a superseded card on its history, the first time only; returns whether this
   * was the first. The card stays superseded: the answer approves nothing on it.
   */
  noteLateAnswer(requestId: string, answer: string, now: number): boolean {
    const card = this.card(requestId);
    if (card?.state !== "superseded") return false;
    if (card.history.some((event) => event.event === LATE_ANSWER)) return false;
    this.#db
      .prepare(`UPDATE decision_cards SET updated_at = ?, ${APPEND_HISTORY} WHERE request_id = ?`)
      .run(now, now, LATE_ANSWER, answer, requestId);
    return true;
  }

  /** Open cards whose expiry has passed, closed as expired for the server to take down. */
  expireCards(now: number): DecisionCard[] {
    const due = this.#db
      .prepare(
        "SELECT * FROM decision_cards WHERE state = 'open' AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .all(now) as unknown as CardRow[];
    return due.flatMap((row) =>
      this.closeCard(row.request_id, "expired", "expired", now, { pendingClose: true })
        ? [this.card(row.request_id)!]
        : [],
    );
  }

  cardsPendingClose(): DecisionCard[] {
    const rows = this.#db
      .prepare("SELECT * FROM decision_cards WHERE pending_close = 1 ORDER BY closed_at")
      .all() as unknown as CardRow[];
    return rows.map(toCard);
  }

  /** The thread no longer shows the card. */
  settleCard(requestId: string, closedAt: number | null): void {
    this.#db
      .prepare(
        "UPDATE decision_cards SET pending_close = 0 WHERE request_id = ? AND closed_at IS ?",
      )
      .run(requestId, closedAt);
  }

  list(ownerThreadId: string, options?: { readonly includeClosed?: boolean }): WorkItem[] {
    const rows = this.#db
      .prepare("SELECT * FROM work_items WHERE owner_thread_id = ? ORDER BY seq")
      .all(ownerThreadId) as unknown as Row[];
    const items = rows.map(toItem);
    return options?.includeClosed === true ? items : items.filter((i) => isOpenStatus(i.status));
  }

  /** Every thread's items, by thread then ref. */
  listAll(options?: { readonly includeClosed?: boolean }): WorkItem[] {
    const rows = this.#db
      .prepare("SELECT * FROM work_items ORDER BY owner_thread_id, seq")
      .all() as unknown as Row[];
    const items = rows.map(toItem);
    return options?.includeClosed === true ? items : items.filter((i) => isOpenStatus(i.status));
  }

  /** Items whose wake time has come, earliest first. */
  dueWakes(now: number): WorkItem[] {
    const rows = this.#db
      .prepare(
        "SELECT * FROM work_items WHERE wake_at IS NOT NULL AND wake_at <= ? ORDER BY wake_at",
      )
      .all(now) as unknown as Row[];
    return rows.map(toItem);
  }

  /** Clears a fired wake, unless the item was given a new one since. */
  clearWake(id: string, wakeAt: number): void {
    this.#db
      .prepare("UPDATE work_items SET wake_at = NULL WHERE id = ? AND wake_at = ?")
      .run(id, wakeAt);
  }

  /**
   * Queues a message to wake `threadId` with an item. The running server sends queued wakes, so a
   * process without a server connection (the CLI) still wakes threads. The key makes it once-only.
   */
  enqueueWake(wake: Omit<QueuedWake, "batchId" | "createdAt">, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO wake_outbox (key, thread_id, item_id, reason, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO NOTHING`,
      )
      .run(wake.key, wake.threadId, wake.itemId, wake.reason, now);
  }

  queuedWakes(): QueuedWake[] {
    const rows = this.#db
      .prepare(
        "SELECT key, thread_id, item_id, batch_id, reason, created_at FROM wake_outbox ORDER BY created_at, key",
      )
      .all() as unknown as Array<{
      key: string;
      thread_id: string;
      item_id: string;
      batch_id: string | null;
      reason: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      key: row.key,
      threadId: row.thread_id,
      itemId: row.item_id,
      batchId: row.batch_id,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  /**
   * Claims the still-unclaimed rows among `keys` for a new batch. Returns its id and the rows it
   * actually claimed: a row another writer took or froze meanwhile is not among them.
   */
  freezeWakeBatch(keys: ReadonlyArray<string>): {
    readonly batchId: string;
    readonly rows: QueuedWake[];
  } {
    const { id } = this.#db.prepare("SELECT lower(hex(randomblob(16))) AS id").get() as {
      id: string;
    };
    this.#db
      .prepare(
        "UPDATE wake_outbox SET batch_id = ? WHERE batch_id IS NULL AND key IN (SELECT value FROM json_each(?))",
      )
      .run(id, JSON.stringify(keys));
    return { batchId: id, rows: this.wakeBatch(id) };
  }

  /** The rows frozen into batch `batchId`. */
  wakeBatch(batchId: string): QueuedWake[] {
    return this.queuedWakes().filter((row) => row.batchId === batchId);
  }

  releaseWakeBatch(batchId: string): void {
    this.#db.prepare("UPDATE wake_outbox SET batch_id = NULL WHERE batch_id = ?").run(batchId);
  }

  deleteQueuedWakes(keys: ReadonlyArray<string>): void {
    this.#db
      .prepare("DELETE FROM wake_outbox WHERE key IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(keys));
  }

  /**
   * The item references a sent wake message covers, kept beside the message so it can be
   * re-rendered or dropped before it starts. Rows older than `keepAfter` are pruned on write.
   */
  putWakeMessage(messageId: string, items: string, now: number, keepAfter: number): void {
    this.#db.prepare("DELETE FROM wake_messages WHERE created_at < ?").run(keepAfter);
    this.#db
      .prepare(
        `INSERT INTO wake_messages (message_id, items, created_at) VALUES (?, ?, ?)
         ON CONFLICT (message_id) DO UPDATE SET items = excluded.items`,
      )
      .run(messageId, items, now);
  }

  setWakeMessageItems(messageId: string, items: string): void {
    this.#db
      .prepare("UPDATE wake_messages SET items = ? WHERE message_id = ?")
      .run(items, messageId);
  }

  wakeMessage(messageId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT items FROM wake_messages WHERE message_id = ?")
      .get(messageId) as { items: string } | undefined;
    return row?.items;
  }

  /**
   * Files a note once per event id: a retry with the same id is a no-op and returns false, so a
   * note is never held or delivered twice.
   */
  putNote(note: AgentNote): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO agent_notes (event_id, thread_id, sender_thread_id, class, text, created_at, sender_label)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
      )
      .run(
        note.eventId,
        note.threadId,
        note.senderThreadId,
        note.class,
        note.text,
        note.createdAt,
        note.senderLabel ?? null,
      );
    return Number(result.changes) > 0;
  }

  /** Raises a waiting routine note to now; returns whether it was waiting and not yet raised. */
  promoteNote(eventId: string, now: number): boolean {
    const result = this.#db
      .prepare(
        `UPDATE agent_notes SET promoted_at = ?
         WHERE event_id = ? AND class = 'routine' AND delivered_message_id IS NULL AND promoted_at IS NULL`,
      )
      .run(now, eventId);
    return Number(result.changes) > 0;
  }

  /**
   * Puts the routine notes recorded under `messageId` back on `threadId`'s queue, for a turn that
   * never ran: no provider read them. Returns their event ids.
   */
  requeueNotesOf(threadId: string, prefix: string, messageId: string, now: number): string[] {
    return this.transaction(() => {
      const rows = this.#db
        .prepare(
          `SELECT event_id FROM agent_notes
           WHERE thread_id = ? AND class = 'routine' AND delivered_message_id = ?`,
        )
        .all(threadId, messageId) as unknown as Array<{ event_id: string }>;
      const ids = rows.map((row) => row.event_id);
      const clear = this.#db.prepare(
        "UPDATE agent_notes SET delivered_message_id = NULL WHERE event_id = ?",
      );
      for (const eventId of ids) {
        clear.run(eventId);
        const key = `${prefix}${eventId}`;
        this.enqueueWake(
          {
            key,
            threadId,
            itemId: key,
            reason: JSON.stringify({ kind: "note", eventId }),
          },
          now,
        );
      }
      return ids;
    });
  }

  /** Records who wrote a message sent from the CLI (`t3 thread send --author`). */
  putMessageAuthor(messageId: string, threadId: string, author: string, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO message_authors (message_id, thread_id, author, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (message_id) DO NOTHING`,
      )
      .run(messageId, threadId, author, now);
  }

  pruneMessageAuthors(before: number): void {
    this.#db.prepare("DELETE FROM message_authors WHERE created_at < ?").run(before);
  }

  messageAuthor(messageId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT author FROM message_authors WHERE message_id = ?")
      .get(messageId) as { author: string } | undefined;
    return row?.author;
  }

  /** `threadId`'s newest messages `author` wrote, at most `limit`. */
  messagesBy(threadId: string, author: string, limit: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT message_id FROM message_authors WHERE thread_id = ? AND author = ?
         ORDER BY created_at DESC, message_id DESC LIMIT ?`,
      )
      .all(threadId, author, limit) as unknown as Array<{ message_id: string }>;
    return rows.map((row) => row.message_id);
  }

  note(eventId: string): AgentNote | undefined {
    const row = this.#db
      .prepare(`SELECT ${NOTE_COLUMNS} FROM agent_notes WHERE event_id = ?`)
      .get(eventId) as NoteRow | undefined;
    return row === undefined ? undefined : toNote(row);
  }

  /** Drops notes filed before `before`, except routine notes still waiting to be delivered. */
  pruneNotes(before: number): void {
    this.#db
      .prepare(
        `DELETE FROM agent_notes WHERE created_at < ?
         AND NOT EXISTS (SELECT 1 FROM wake_outbox WHERE wake_outbox.key = 'note:' || agent_notes.event_id)`,
      )
      .run(before);
  }

  /** One thread's notes, newest first. */
  listNotes(threadId: string, limit: number): AgentNote[] {
    const rows = this.#db
      .prepare(
        `SELECT ${NOTE_COLUMNS} FROM agent_notes
         WHERE thread_id = ? ORDER BY created_at DESC, event_id DESC LIMIT ?`,
      )
      .all(threadId, limit) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  /** One thread's routine notes still waiting for a turn, all of them, newest first. */
  waitingNotes(threadId: string): AgentNote[] {
    const rows = this.#db
      .prepare(
        `SELECT ${NOTE_COLUMNS} FROM agent_notes
         WHERE thread_id = ? AND class = 'routine' AND delivered_message_id IS NULL
         ORDER BY created_at DESC, event_id DESC`,
      )
      .all(threadId) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  /** One thread's delivered and FYI notes, newest first, at most `limit`. */
  settledNotes(threadId: string, limit: number): AgentNote[] {
    const rows = this.#db
      .prepare(
        `SELECT ${NOTE_COLUMNS} FROM agent_notes
         WHERE thread_id = ? AND (class <> 'routine' OR delivered_message_id IS NOT NULL)
         ORDER BY created_at DESC, event_id DESC LIMIT ?`,
      )
      .all(threadId, limit) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  /** Every note of `threadId` that rode the turn of one of `messageIds`. */
  notesDeliveredWith(threadId: string, messageIds: ReadonlyArray<string>): AgentNote[] {
    const rows = this.#db
      .prepare(
        `SELECT ${NOTE_COLUMNS} FROM agent_notes
         WHERE thread_id = ? AND delivered_message_id IN (SELECT value FROM json_each(?))
         ORDER BY created_at DESC, event_id DESC`,
      )
      .all(threadId, JSON.stringify(messageIds)) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  /** Every kept wake message id with its stored item references. */
  wakeMessages(): Array<{ readonly messageId: string; readonly items: string }> {
    const rows = this.#db
      .prepare("SELECT message_id, items FROM wake_messages")
      .all() as unknown as Array<{ message_id: string; items: string }>;
    return rows.map((row) => ({ messageId: row.message_id, items: row.items }));
  }

  /** Records the message whose turn carried these notes, so the thread can show them under it. */
  markNotesDelivered(eventIds: ReadonlyArray<string>, messageId: string): void {
    const update = this.#db.prepare(
      "UPDATE agent_notes SET delivered_message_id = ? WHERE event_id = ? AND delivered_message_id IS NULL",
    );
    this.transaction(() => {
      for (const eventId of eventIds) update.run(messageId, eventId);
    });
  }

  /**
   * Claims `threadId`'s queued notes that no wake batch holds for the turn of `messageId`: in one
   * transaction, records `messageId` on each and takes it off the queue. Returns every note of the
   * thread recorded under `messageId`, so a retried or recovered start of the same message gets
   * the same notes again. A note another message already carried stays with that one.
   */
  claimNotesFor(threadId: string, prefix: string, messageId: string): AgentNote[] {
    return this.transaction(() => {
      const rows = this.queuedWakes().filter(
        (row) => row.threadId === threadId && row.batchId === null && row.itemId.startsWith(prefix),
      );
      this.markNotesDelivered(
        rows.map((row) => row.itemId.slice(prefix.length)),
        messageId,
      );
      this.deleteQueuedWakes(rows.map(({ key }) => key));
      const notes = this.#db
        .prepare(
          `SELECT ${NOTE_COLUMNS} FROM agent_notes
           WHERE thread_id = ? AND delivered_message_id = ? ORDER BY created_at, event_id`,
        )
        .all(threadId, messageId) as unknown as NoteRow[];
      return notes.map(toNote);
    });
  }

  /** Removes and returns `threadId`'s queued notes that no wake batch has claimed. */
  takeNoteWakes(threadId: string, prefix: string): QueuedWake[] {
    return this.transaction(() => {
      const rows = this.queuedWakes().filter(
        (row) => row.threadId === threadId && row.batchId === null && row.itemId.startsWith(prefix),
      );
      this.deleteQueuedWakes(rows.map(({ key }) => key));
      return rows;
    });
  }

  /** Notes whose text contains every word of `query`, newest first. */
  searchNotes(query: string, limit: number): AgentNote[] {
    const words = query
      .trim()
      .split(/\s+/u)
      .filter((word) => word !== "");
    if (words.length === 0) return [];
    const where = words.map(() => "instr(lower(text), ?) > 0").join(" AND ");
    const rows = this.#db
      .prepare(
        `SELECT ${NOTE_COLUMNS} FROM agent_notes
         WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...words.map((word) => word.toLowerCase()), limit) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  /** The last value an outside signal (a worker run, a PR's state) had for an item. */
  signal(itemId: string, signal: string): string | undefined {
    const row = this.#db
      .prepare("SELECT value FROM item_signals WHERE item_id = ? AND signal = ?")
      .get(itemId, signal) as { value: string } | undefined;
    return row?.value;
  }

  setSignal(itemId: string, signal: string, value: string): void {
    this.#db
      .prepare(
        `INSERT INTO item_signals (item_id, signal, value) VALUES (?, ?, ?)
         ON CONFLICT (item_id, signal) DO UPDATE SET value = excluded.value`,
      )
      .run(itemId, signal, value);
  }

  /**
   * Items this thread closed since its last turn block, and marks now as the last block. The
   * first block for a thread reports nothing closed.
   */
  takeClosedSinceLastBlock(ownerThreadId: string, now: number): WorkItem[] {
    const mark = this.#db
      .prepare("SELECT last_block_at FROM thread_marks WHERE thread_id = ?")
      .get(ownerThreadId) as { last_block_at: number } | undefined;
    this.#db
      .prepare(
        `INSERT INTO thread_marks (thread_id, last_block_at) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET last_block_at = excluded.last_block_at`,
      )
      .run(ownerThreadId, now);
    if (mark === undefined) return [];
    return this.list(ownerThreadId, { includeClosed: true }).filter(
      (item) => !isOpenStatus(item.status) && item.updatedAt > mark.last_block_at,
    );
  }
  /** Records a reported wake, replacing the thread's earlier one from the same source. */
  setReportedWake(wake: Omit<ReportedWake, "updatedAt">, now: number): ReportedWake {
    this.#db
      .prepare(
        `INSERT INTO next_wakes (thread_id, source, at, label, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (thread_id, source) DO UPDATE SET
           at = excluded.at, label = excluded.label, updated_at = excluded.updated_at`,
      )
      .run(wake.threadId, wake.source, wake.at, wake.label, now);
    return { ...wake, updatedAt: now };
  }

  /** Removes the thread's reported wake from `source`; true when there was one. */
  clearReportedWake(threadId: string, source: string): boolean {
    const result = this.#db
      .prepare("DELETE FROM next_wakes WHERE thread_id = ? AND source = ?")
      .run(threadId, source);
    return Number(result.changes) > 0;
  }

  /** The thread's reported wakes, earliest first. */
  reportedWakes(threadId: string): ReportedWake[] {
    const rows = this.#db
      .prepare(
        "SELECT thread_id, source, at, label, updated_at FROM next_wakes WHERE thread_id = ? ORDER BY at",
      )
      .all(threadId) as unknown as Array<{
      thread_id: string;
      source: string;
      at: number;
      label: string | null;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      threadId: row.thread_id,
      source: row.source,
      at: row.at,
      label: row.label,
      updatedAt: row.updated_at,
    }));
  }
}
