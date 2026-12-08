import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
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

/** The web client's "Make agent" marks a thread as a standing agent here; the shelf reads it. */
const AGENT_ROLES_ROUTE = "/api/personal/agent-roles";

/** Inner circle: the agents William talks with. Area: an area-of-focus agent that wakes on items. */
export const AgentRole = Schema.Literals(["inner", "area"]);
export type AgentRole = typeof AgentRole.Type;

const RolesFile = Schema.Struct({ roles: Schema.Record(Schema.String, AgentRole) });
const RolesJson = Schema.fromJsonString(RolesFile);
const decodeRoles = Schema.decodeUnknownEffect(RolesJson);
const encodeRoles = Schema.encodeEffect(RolesJson);

type Roles = Readonly<Record<string, AgentRole>>;

/** Agent roles in a small JSON file beside, not inside, T3's database. */
export const makeAgentRolesFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let roles: Roles = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeRoles),
    Effect.map((file): Roles => ({ ...file.roles })),
    // A missing or unreadable file starts empty.
    Effect.orElseSucceed((): Roles => ({})),
  );
  const save = Effect.suspend(() => encodeRoles({ roles })).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Agent roles could not save their file", { cause }),
    ),
  );
  /** Sets the thread's role, or clears it with null. */
  const set = (threadId: string, role: AgentRole | null) =>
    Effect.suspend(() => {
      if ((roles[threadId] ?? null) === role) return Effect.void;
      const { [threadId]: _previous, ...rest } = roles;
      roles = role === null ? rest : { ...rest, [threadId]: role };
      return save;
    });
  return {
    roles: (): Roles => roles,
    set,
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
    readonly setRole: (threadId: string, role: AgentRole | null) => Effect.Effect<void>;
  }
>()("t3/personal/agentRoles") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const path = yield* Path.Path;
  const file = yield* makeAgentRolesFile(
    path.join(config.stateDir, "personal", "agent-roles.json"),
  );
  const start = forkParked(
    Stream.runForEach(engine.streamDomainEvents, file.observe).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Agent roles event stream failed", { cause })),
    ),
  );
  return {
    start,
    service: AgentRoles.of({ roles: Effect.sync(file.roles), setRole: file.set }),
  };
});

const SetRoleBody = Schema.Struct({ threadId: Schema.String, role: Schema.NullOr(AgentRole) });

const listRoute = (agentRoles: AgentRoles["Service"]) =>
  HttpRouter.add(
    "GET",
    AGENT_ROLES_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      return HttpServerResponse.jsonUnsafe({ roles: yield* agentRoles.roles });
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
      yield* agentRoles.setRole(body.value.threadId, body.value.role);
      return HttpServerResponse.jsonUnsafe({ role: body.value.role });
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
    return Layer.mergeAll(listRoute(agentRoles), setRoute(agentRoles));
  }),
).pipe(Layer.provide(layerService));
