// @effect-diagnostics nodeBuiltinImport:off -- a synchronous side store, kept apart from T3's database.
import * as NodeSqlite from "node:sqlite";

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

const CLOSED: ReadonlySet<WorkItemStatus> = new Set(["done", "dropped"]);
export const isOpenStatus = (status: WorkItemStatus): boolean => !CLOSED.has(status);

export interface WorkItemLinks {
  readonly prUrl?: string | undefined;
  readonly workerThreadId?: string | undefined;
  readonly urls?: ReadonlyArray<string> | undefined;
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
  readonly links: WorkItemLinks;
  readonly note: string | null;
  /** Epoch ms. */
  readonly wakeAt: number | null;
  readonly wakeVersion: number;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkItemInput {
  readonly ownerThreadId: string;
  readonly requester: string;
  readonly title: string;
  readonly status?: WorkItemStatus | undefined;
  readonly links?: WorkItemLinks | undefined;
  readonly note?: string | undefined;
  readonly wakeAt?: number | undefined;
}

export interface WorkItemPatch {
  readonly title?: string | undefined;
  readonly status?: WorkItemStatus | undefined;
  /** Merged into the existing links. */
  readonly links?: WorkItemLinks | undefined;
  /** `null` clears it. */
  readonly note?: string | null | undefined;
  /** `null` clears it. */
  readonly wakeAt?: number | null | undefined;
}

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
  readonly links: string;
  readonly note: string | null;
  readonly wake_at: number | null;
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
});

const toItem = (row: Row): WorkItem => ({
  id: row.id,
  ref: `W${row.seq}`,
  ownerThreadId: row.owner_thread_id,
  requester: row.requester,
  title: row.title,
  status: (WORK_ITEM_STATUSES as ReadonlyArray<string>).includes(row.status)
    ? (row.status as WorkItemStatus)
    : "worker on it",
  links: toLinks(row.links),
  note: row.note,
  wakeAt: row.wake_at,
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
    });
  }

  transaction<A>(run: () => A): A {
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
    // @effect-diagnostics-next-line cryptoRandomUUID:off -- a plain synchronous class, outside Effect.
    const id = `wi_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const next = this.#db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM work_items WHERE owner_thread_id = ?")
      .get(input.ownerThreadId) as { seq: number };
    this.#db
      .prepare(
        `INSERT INTO work_items
          (id, owner_thread_id, seq, requester, title, status, links, note, wake_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerThreadId,
        next.seq,
        input.requester,
        input.title.trim(),
        input.status ?? "worker on it",
        JSON.stringify(compactLinks(input.links ?? {})),
        input.note ?? null,
        input.wakeAt ?? null,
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
    this.#db
      .prepare(
        `UPDATE work_items SET title = ?, status = ?, links = ?, note = ?, wake_at = ?,
           wake_version = wake_version + ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title?.trim() || current.title,
        patch.status ?? current.status,
        JSON.stringify(links),
        patch.note === undefined ? current.note : patch.note,
        patch.wakeAt === undefined ? current.wakeAt : patch.wakeAt,
        patch.wakeAt === undefined ? 0 : 1,
        now,
        id,
      );
    return this.get(id);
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

  freezeWakeBatch(keys: ReadonlyArray<string>): string {
    const { id } = this.#db.prepare("SELECT lower(hex(randomblob(16))) AS id").get() as {
      id: string;
    };
    this.#db
      .prepare(
        "UPDATE wake_outbox SET batch_id = ? WHERE batch_id IS NULL AND key IN (SELECT value FROM json_each(?))",
      )
      .run(id, JSON.stringify(keys));
    return id;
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
}
