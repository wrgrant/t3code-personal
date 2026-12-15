import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as AgentSoul from "./agentSoul/AgentSoul.ts";
import { committedSoulSlugs } from "./agentSoul/soulFile.ts";

/** The web client's "Make agent" marks a thread as a standing agent here; the shelf reads it. */
const AGENT_ROLES_ROUTE = "/api/personal/agent-roles";

/** Inner circle: the agents William talks with. Area: an area-of-focus agent that wakes on items. */
export const AgentRole = Schema.Literals(["inner", "area"]);
export type AgentRole = typeof AgentRole.Type;

/** A SOUL.md lives at `agents/<slug>/SOUL.md` in the vault (`personal/agentSoul/soulFile.ts`). */
export const SOUL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SoulSlug = Schema.String.check(Schema.isPattern(SOUL_SLUG_PATTERN));

const RolesFile = Schema.Struct({
  roles: Schema.Record(Schema.String, AgentRole),
  /** Each agent thread's SOUL.md slug; a malformed one is dropped on read, not the whole file. */
  soul: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const RolesJson = Schema.fromJsonString(RolesFile);
const decodeRoles = Schema.decodeUnknownEffect(RolesJson);
const encodeRoles = Schema.encodeEffect(RolesJson);

type Roles = Readonly<Record<string, AgentRole>>;
type Souls = Readonly<Record<string, string>>;

/** Agent roles and SOUL.md slugs in a small JSON file beside, not inside, T3's database. */
export const makeAgentRolesFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const empty = (): { roles: Roles; souls: Souls } => ({ roles: {}, souls: {} });
  // Saving over a file we couldn't read would wipe every role, so it is moved aside first;
  // if even that fails, nothing is saved until the next start.
  let canSave = true;
  const moveAside = Effect.fn("AgentRoles.moveAside")(
    function* (cause: unknown) {
      const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
      const aside = `${filePath}.corrupt-${stamp}`;
      yield* fs.rename(filePath, aside);
      yield* Effect.logWarning(
        "Agent roles file was unreadable; moved it aside and started empty",
        {
          aside,
          cause,
        },
      );
    },
    (effect, cause) =>
      effect.pipe(
        Effect.catchCause((renameCause) => {
          canSave = false;
          return Effect.logError("Agent roles file was unreadable and could not be moved aside", {
            filePath,
            cause,
            renameCause,
          });
        }),
        Effect.map(empty),
      ),
  );
  let { roles, souls } = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeRoles),
    Effect.map((file): { roles: Roles; souls: Souls } => ({
      roles: { ...file.roles },
      souls: Object.fromEntries(
        Object.entries(file.soul ?? {}).filter(
          ([threadId, slug]) => threadId in file.roles && SOUL_SLUG_PATTERN.test(slug),
        ),
      ),
    })),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(empty())),
    Effect.catch(moveAside),
  );
  const write = Effect.suspend(() =>
    encodeRoles(Object.keys(souls).length === 0 ? { roles } : { roles, soul: souls }),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Agent roles could not save their file", { cause }),
    ),
  );
  const save = Effect.suspend(() =>
    canSave
      ? write
      : Effect.logWarning("Agent roles are not saved; their old file is still in the way"),
  );
  const without = <V>(record: Readonly<Record<string, V>>, key: string) => {
    const { [key]: _previous, ...rest } = record;
    return rest;
  };
  /** Sets the thread's role, or clears it with null; a thread that stops being an agent loses its soul. */
  const set = (threadId: string, role: AgentRole | null) =>
    Effect.suspend(() => {
      if ((roles[threadId] ?? null) === role) return Effect.void;
      roles = role === null ? without(roles, threadId) : { ...roles, [threadId]: role };
      if (role === null) souls = without(souls, threadId);
      return save;
    });
  /** Sets an agent thread's SOUL.md slug, or clears it with null. False when the thread is no agent. */
  const setSoul = (threadId: string, slug: string | null) =>
    Effect.suspend(() => {
      if (slug !== null && !(threadId in roles)) return Effect.succeed(false);
      if ((souls[threadId] ?? null) === slug) return Effect.succeed(true);
      souls = slug === null ? without(souls, threadId) : { ...souls, [threadId]: slug };
      return Effect.as(save, true);
    });
  return {
    roles: (): Roles => roles,
    souls: (): Souls => souls,
    set,
    setSoul,
    /** A deleted thread stops being an agent; settling, archiving and runs leave the role alone. */
    observe: (event: Pick<OrchestrationV2DomainEvent, "type" | "threadId">) =>
      event.type === "thread.deleted" && event.threadId in roles
        ? set(event.threadId, null)
        : Effect.void,
  };
});

export class AgentRoles extends Context.Service<
  AgentRoles,
  {
    readonly roles: Effect.Effect<Roles>;
    readonly souls: Effect.Effect<Souls>;
    readonly setRole: (threadId: string, role: AgentRole | null) => Effect.Effect<void>;
    readonly setSoul: (threadId: string, slug: string | null) => Effect.Effect<boolean>;
  }
>()("t3/personal/agentRoles") {}

/** The running server's souls; `make` sets it. Empty until then and in upstream tests. */
let currentSouls: () => Souls = () => ({});

/** The SOUL.md slug of an agent thread, such as `david`, or undefined. */
export const soulSlugOf = (threadId: string): string | undefined => currentSouls()[threadId];

export const setSoulsForTests = (souls: Souls | undefined): void => {
  currentSouls = () => souls ?? {};
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const path = yield* Path.Path;
  const file = yield* makeAgentRolesFile(
    path.join(config.stateDir, "personal", "agent-roles.json"),
  );
  currentSouls = file.souls;
  const soul = AgentSoul.register({ stateDir: config.stateDir, souls: file.souls });
  yield* Effect.addFinalizer(() => Effect.sync(soul.unregister));
  const start = forkParked(
    Stream.runForEach(engine.streamDomainEvents, (event) =>
      Effect.andThen(file.observe(event), soul.observe(event)),
    ).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Agent roles event stream failed", { cause })),
    ),
  );
  return {
    start,
    service: AgentRoles.of({
      roles: Effect.sync(file.roles),
      souls: Effect.sync(file.souls),
      setRole: file.set,
      setSoul: file.setSoul,
    }),
  };
});

/** `role`, `soul` or both; a role cleared to null takes the soul with it. */
const SetRoleBody = Schema.Struct({
  threadId: Schema.String,
  role: Schema.optionalKey(Schema.NullOr(AgentRole)),
  soul: Schema.optionalKey(Schema.NullOr(SoulSlug)),
});

const listRoute = (agentRoles: AgentRoles["Service"]) =>
  HttpRouter.add(
    "GET",
    AGENT_ROLES_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const souls = yield* agentRoles.souls;
      const mapped = new Set(Object.values(souls));
      return HttpServerResponse.jsonUnsafe({
        roles: yield* agentRoles.roles,
        soul: souls,
        // Each soul's load status, so the shelf can flag one the agent isn't getting.
        soulStatus: yield* Effect.promise(() => AgentSoul.soulStatuses(souls)),
        // Committed souls no agent runs on, so the shelf can offer to attach them.
        unmappedSouls: (yield* Effect.promise(() => committedSoulSlugs())).filter(
          (slug) => !mapped.has(slug),
        ),
      });
    }),
  );

const setRoute = (agentRoles: AgentRoles["Service"]) =>
  HttpRouter.add(
    "POST",
    AGENT_ROLES_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SetRoleBody)),
        Effect.option,
      );
      if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
      const { threadId, role, soul } = body.value;
      if (role !== undefined) yield* agentRoles.setRole(threadId, role);
      if (soul !== undefined && !(yield* agentRoles.setSoul(threadId, soul))) {
        return HttpServerResponse.text("Only an agent thread has a soul", { status: 409 });
      }
      return HttpServerResponse.jsonUnsafe({
        role: (yield* agentRoles.roles)[threadId] ?? null,
        soul: (yield* agentRoles.souls)[threadId] ?? null,
      });
    }),
  );

const layerService = Layer.effect(
  AgentRoles,
  Effect.gen(function* () {
    const built = yield* make;
    yield* built.start;
    return built.service;
  }),
);

/** The roles store and its routes; mounted beside the server's other raw routes. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const agentRoles = yield* AgentRoles;
    return Layer.mergeAll(listRoute(agentRoles), setRoute(agentRoles), AgentSoul.route);
  }),
).pipe(Layer.provide(layerService));
