// oxlint-disable effecttsgo/node-builtin-import -- a synchronous side store, kept apart from T3's database.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { DEFAULT_THREAD_THRESHOLD, DEFAULT_THRESHOLD, type Recall } from "./recall.ts";

export interface RecallSettings {
  readonly enabled: boolean;
  /** The lift a note needs. */
  readonly threshold: number;
  /** The lift a thread needs. */
  readonly threadThreshold: number;
}

export const DEFAULT_SETTINGS: RecallSettings = {
  enabled: false,
  threshold: DEFAULT_THRESHOLD,
  threadThreshold: DEFAULT_THREAD_THRESHOLD,
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS recalls (
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  recall_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, message_id)
);
`;

const number = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return value !== undefined && Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * What a thread's first message was given, and the switch and thresholds, in their own SQLite
 * file in the server's state folder, never in `statev2.sqlite`.
 */
export class RecallStore {
  readonly #db: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;");
    this.#db.exec(SCHEMA);
  }

  settings(): RecallSettings {
    const rows = this.#db.prepare("SELECT key, value FROM settings").all() as Array<{
      key: string;
      value: string;
    }>;
    const values = new Map(rows.map((row) => [row.key, row.value]));
    return {
      enabled: values.get("enabled") === "true",
      threshold: number(values.get("threshold"), DEFAULT_SETTINGS.threshold),
      threadThreshold: number(values.get("threadThreshold"), DEFAULT_SETTINGS.threadThreshold),
    };
  }

  setSettings(next: Partial<RecallSettings>): RecallSettings {
    const upsert = this.#db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const key of ["enabled", "threshold", "threadThreshold"] as const) {
      if (next[key] !== undefined) upsert.run(key, String(next[key]));
    }
    return this.settings();
  }

  /** What this message was given, if a turn already started for it. */
  forMessage(threadId: string, messageId: string): Recall | undefined {
    const row = this.#db
      .prepare("SELECT recall_json FROM recalls WHERE thread_id = ? AND message_id = ?")
      .get(threadId, messageId) as { recall_json: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.recall_json) as Recall);
  }

  /** Every recall in the thread by message id, for the timeline. */
  forThread(threadId: string): Record<string, Recall> {
    const rows = this.#db
      .prepare("SELECT message_id, recall_json FROM recalls WHERE thread_id = ?")
      .all(threadId) as Array<{ message_id: string; recall_json: string }>;
    return Object.fromEntries(
      rows.map((row) => [row.message_id, JSON.parse(row.recall_json) as Recall]),
    );
  }

  record(threadId: string, messageId: string, recall: Recall, now: number) {
    this.#db
      .prepare(
        "INSERT OR IGNORE INTO recalls (thread_id, message_id, recall_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, messageId, JSON.stringify(recall), now);
  }

  forgetThread(threadId: string) {
    this.#db.prepare("DELETE FROM recalls WHERE thread_id = ?").run(threadId);
  }

  close() {
    this.#db.close();
  }
}
