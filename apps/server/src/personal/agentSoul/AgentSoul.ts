// oxlint-disable effecttsgo/node-builtin-import -- a synchronous pins file beside T3's state, like the work-item store.
/**
 * Each agent thread's SOUL.md, handed to its provider with T3's runtime instructions through
 * `withThreadInstructions`, which ProviderSessionManager calls on every turn, resume and compaction.
 * Adapters already re-send runtime instructions after a compaction, so the soul survives it.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AuthOrchestrationOperateScope, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import type {
  ProviderAdapterV2Error,
  ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../../http.ts";
import { requestUrl } from "../../requestUrl.ts";
import { SoulPins, vaultReader, type Pins } from "./pins.ts";
import {
  SOUL_CHAR_CAP,
  readSoul,
  soulHistory,
  statusReason,
  vaultDir,
  type SoulStatus,
} from "./soulFile.ts";

const ROUTE = "/api/personal/agent-soul";

interface Registered {
  readonly souls: () => Readonly<Record<string, string>>;
  readonly pins: SoulPins;
}

let registered: Registered | undefined;

interface SeamInput {
  readonly threadId: string;
  readonly providerThread: {
    readonly id: string;
    readonly nativeThreadRef?: { readonly nativeId: string | null } | null | undefined;
  };
}

/** The native session is the context: a fresh start or a new session gets a new one. */
const contextOf = (input: SeamInput) =>
  `${input.providerThread.id}#${input.providerThread.nativeThreadRef?.nativeId ?? ""}`;

/**
 * The turn input with the thread's soul as `threadInstructions`; unchanged for a thread without
 * one. Never fails: a soul that can't be read must not fail the turn.
 */
export const withThreadInstructions = <I extends SeamInput>(input: I): Effect.Effect<I> => {
  const current = registered;
  if (current === undefined) return Effect.succeed(input);
  return Effect.promise(() =>
    current.pins.instructionsFor(input.threadId, current.souls()[input.threadId], contextOf(input)),
  ).pipe(
    Effect.map((text) => (text === undefined ? input : { ...input, threadInstructions: text })),
    Effect.catchCause(() => Effect.succeed(input)),
  );
};

const readPins = (filePath: string): Pins => {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Pins) : {};
  } catch {
    return {};
  }
};

const writePins = (filePath: string) => (pins: Pins) => {
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify(pins));
    NodeFS.renameSync(temporary, filePath);
  } catch {
    // A lost pin only means the next turn reads the committed version again.
  }
};

/** Starts delivery for the roles file's souls; the pins live in `<stateDir>/personal/`. */
export function register(input: {
  readonly stateDir: string;
  readonly souls: () => Readonly<Record<string, string>>;
}): {
  readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly unregister: () => void;
} {
  const filePath = NodePath.join(input.stateDir, "personal", "agent-soul-pins.json");
  const pins = new SoulPins(readPins(filePath), vaultReader(), writePins(filePath));
  const entry: Registered = { souls: input.souls, pins };
  registered = entry;
  const freshRuns = new Set<string>();
  return {
    observe: (event) =>
      Effect.sync(() => {
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "compaction" &&
          event.payload.status === "completed"
        ) {
          pins.endContext(event.threadId);
        } else if (
          event.type === "run.updated" &&
          event.payload.freshContext === true &&
          !freshRuns.has(event.payload.id)
        ) {
          freshRuns.add(event.payload.id);
          pins.endContext(event.threadId);
        } else if (event.type === "thread.deleted") {
          pins.forget(event.threadId);
        }
      }),
    unregister: () => {
      if (registered === entry) registered = undefined;
    },
  };
}

/** Each mapped soul's load status, read from the vault (a few git calls per agent). */
export async function soulStatuses(
  souls: Readonly<Record<string, string>>,
): Promise<Record<string, SoulStatus>> {
  const entries = await Promise.all(
    Object.entries(souls).map(
      async ([threadId, slug]) => [threadId, (await readSoul(slug)).status] as const,
    ),
  );
  return Object.fromEntries(entries);
}

/** What the Instructions dialog shows for one agent thread. */
export async function describeSoul(threadId: string) {
  const current = registered;
  const slug = current?.souls()[threadId];
  if (current === undefined || slug === undefined) return { threadId, slug: null };
  const [read, history] = await Promise.all([readSoul(slug), soulHistory(slug)]);
  const pin = current.pins.current()[threadId];
  const committedBlob = read.committed?.blob;
  const applied =
    pin === undefined || pin.slug !== slug
      ? ("unknown" as const)
      : pin.status !== "ok" || pin.blob === undefined
        ? ("not-loaded" as const)
        : pin.blob === committedBlob
          ? ("applied" as const)
          : ("pending" as const);
  return {
    threadId,
    slug,
    vaultDir: vaultDir(),
    path: read.path,
    absolutePath: NodePath.join(vaultDir(), read.path),
    status: read.status,
    reason: statusReason(read),
    cap: SOUL_CHAR_CAP,
    committedChars: read.committed?.chars ?? null,
    pendingChars: read.pendingChars ?? null,
    committedBlob: committedBlob ?? null,
    applied,
    appliedBlob: pin?.blob ?? null,
    appliedAt: pin?.pinnedAt ?? null,
    commits: history.commits,
    uncommitted: history.uncommitted,
  };
}

const SOUL_TURNS = new Set<PropertyKey>(["startTurn", "resumeTurn", "compactThread"]);

/**
 * The runtime with its start, resume and compact inputs passed through `withThreadInstructions`.
 * A proxy, so every other member (live getters, later reassignments) reads through unchanged.
 */
export function withSoulTurns(
  runtime: ProviderAdapterV2SessionRuntime,
): ProviderAdapterV2SessionRuntime {
  return new Proxy(runtime, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (!SOUL_TURNS.has(property) || typeof value !== "function") return value;
      return <I extends SeamInput>(input: I) =>
        withThreadInstructions(input).pipe(
          Effect.flatMap((soul) =>
            (value as (input: I) => Effect.Effect<unknown, ProviderAdapterV2Error>).call(
              target,
              soul,
            ),
          ),
        );
    },
  });
}

/** `GET /api/personal/agent-soul?threadId=`: the soul's state, owner (operate scope) only. */
export const route = HttpRouter.add(
  "GET",
  ROUTE,
  Effect.gen(function* () {
    // The file can hold private notes, so reading it takes the owner's operate scope.
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const threadId = Option.getOrUndefined(requestUrl(request))?.searchParams.get("threadId");
    if (!threadId) return HttpServerResponse.text("threadId is required", { status: 400 });
    return HttpServerResponse.jsonUnsafe(yield* Effect.promise(() => describeSoul(threadId)));
  }),
);
