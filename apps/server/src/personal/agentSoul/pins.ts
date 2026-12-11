/**
 * One soul version per context. A thread runs on the version it first got in its current native
 * session until that context ends (a compaction, a fresh start, a new native session), so a commit
 * to SOUL.md never changes a live prompt and never costs a prompt-cache miss.
 */
import {
  readCommittedBlob,
  readSoul,
  soulBlock,
  soulPath,
  vaultDir,
  type SoulRead,
  type SoulStatus,
} from "./soulFile.ts";

export interface SoulPin {
  readonly slug: string;
  /** The native session the version was handed to; a new one starts a new context. */
  readonly context: string;
  readonly status: SoulStatus;
  /** The committed blob handed out, when it loaded. */
  readonly blob?: string;
  readonly pinnedAt: string;
}

export type Pins = Readonly<Record<string, SoulPin>>;

export interface SoulReader {
  readonly read: (slug: string) => Promise<SoulRead>;
  readonly blob: (blob: string) => Promise<string>;
}

export const vaultReader = (vault?: string): SoulReader => ({
  read: (slug) => readSoul(slug, vault),
  blob: (blob) => readCommittedBlob(vault ?? vaultDir(), blob),
});

/**
 * Keeps the pins and hands out each thread's instructions. `save` persists the pins so a server
 * restart keeps a thread on the same version.
 */
export class SoulPins {
  private pins: Record<string, SoulPin>;
  /** Contexts that ended (compaction, fresh start) since their pin was made. */
  private readonly ended = new Set<string>();
  private readonly texts = new Map<string, string>();
  private readonly reader: SoulReader;
  private readonly save: (pins: Pins) => void;
  private readonly now: () => string;

  constructor(
    initial: Pins,
    reader: SoulReader,
    save: (pins: Pins) => void,
    // oxlint-disable-next-line effecttsgo/global-date -- a plain class outside Effect; only a timestamp for the dialog.
    now: () => string = () => new Date().toISOString(),
  ) {
    this.pins = { ...initial };
    this.reader = reader;
    this.save = save;
    this.now = now;
  }

  current(): Pins {
    return this.pins;
  }

  /** The thread's context ended: its next turn reads the committed version again. */
  endContext(threadId: string): void {
    if (threadId in this.pins) this.ended.add(threadId);
  }

  forget(threadId: string): void {
    if (!(threadId in this.pins)) return;
    const { [threadId]: _dropped, ...rest } = this.pins;
    this.pins = rest;
    this.ended.delete(threadId);
    this.save(this.pins);
  }

  /** The instructions block for this turn, or undefined for a thread without a soul. */
  async instructionsFor(
    threadId: string,
    slug: string | undefined,
    context: string,
  ): Promise<string | undefined> {
    if (slug === undefined) {
      this.forget(threadId);
      return undefined;
    }
    const pin = this.pins[threadId];
    if (
      pin !== undefined &&
      pin.slug === slug &&
      pin.context === context &&
      pin.status === "ok" &&
      pin.blob !== undefined &&
      !this.ended.has(threadId)
    ) {
      const text = await this.pinnedText(pin.blob);
      if (text !== undefined) {
        return soulBlock({ slug, path: soulPath(slug), status: "ok" }, pin.blob, text);
      }
    }
    // A soul that failed to load is read again each turn, so a fix applies at once.
    const read = await this.reader.read(slug);
    const blob = read.status === "ok" ? read.committed?.blob : undefined;
    if (blob !== undefined && read.committed !== undefined)
      this.texts.set(blob, read.committed.text);
    this.ended.delete(threadId);
    const next: SoulPin = {
      slug,
      context,
      status: read.status,
      ...(blob === undefined ? {} : { blob }),
      pinnedAt: this.now(),
    };
    if (
      pin === undefined ||
      pin.slug !== next.slug ||
      pin.context !== next.context ||
      pin.status !== next.status ||
      pin.blob !== next.blob
    ) {
      this.pins = { ...this.pins, [threadId]: next };
      this.save(this.pins);
    }
    return soulBlock(read);
  }

  private async pinnedText(blob: string): Promise<string | undefined> {
    const cached = this.texts.get(blob);
    if (cached !== undefined) return cached;
    const text = await this.reader.blob(blob).catch(() => undefined);
    if (text !== undefined) this.texts.set(blob, text);
    return text;
  }
}
