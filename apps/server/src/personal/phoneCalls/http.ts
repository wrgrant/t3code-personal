import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import { apnsConfigPath, keyedSender, loadApnsConfig, newRingId, type PushSender } from "./apns.ts";
import { devicesPath } from "./deviceStore.ts";
import { PhoneCalls, setCurrentPhoneCalls } from "./PhoneCalls.ts";

/**
 * The phone's side of incoming calls (README: phoneIncomingCalls): it registers its VoIP token,
 * and reports a ring declined or rung out (or answered but unable to start its call). Answering
 * reaches the server as the voice call's `ringId` (VoiceCall.ts), which opens the call with the
 * ring's reason.
 */
const DEVICE_ROUTE = "/api/personal/phone/device";
const RING_ROUTE = "/api/personal/phone/ring";

const RingBody = Schema.Struct({
  ringId: Schema.String,
  /**
   * `answering`: William picked up and the phone is starting the call, which holds the missed
   * timer for its grace. The answer itself is the voice call's `ringId`.
   */
  event: Schema.Literals(["answering", "declined", "missed"]),
});

/** The server's phone calls, also handed to the `t3_call_william` tool (tool.ts). */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const services = yield* Effect.context<never>();
  const run = Effect.runForkWith(services);
  const runSync = Effect.runSyncWith(services);
  const configPath = apnsConfigPath(config.stateDir);
  let sender: { readonly key: string; readonly sender: PushSender } | null = null;
  const phoneCalls = new PhoneCalls({
    devicesPath: devicesPath(config.stateDir),
    // Read per ring, so a key William adds works without a restart.
    apns: async () => {
      const loaded = await loadApnsConfig(configPath);
      if (typeof loaded === "string") return loaded;
      // A changed apns.json gets new senders; an unchanged one keeps their provider tokens.
      const key = JSON.stringify(loaded);
      if (sender?.key !== key) sender = { key, sender: keyedSender(loaded) };
      return sender.sender;
    },
    now: () => runSync(Clock.currentTimeMillis),
    setTimer: (task, ms) =>
      void run(Effect.sleep(ms).pipe(Effect.andThen(Effect.promise(task)), Effect.ignore)),
    newId: newRingId,
    log: (message, data) => void run(Effect.logInfo(message, data)),
  });
  setCurrentPhoneCalls(phoneCalls);
  yield* Effect.addFinalizer(() => Effect.sync(() => setCurrentPhoneCalls(undefined)));
  return phoneCalls;
});

const jsonBody = <S extends Schema.Top>(schema: S) =>
  HttpServerRequest.HttpServerRequest.pipe(
    Effect.flatMap((request) => request.json),
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.option,
  );

export const routes = (phoneCalls: PhoneCalls) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      DEVICE_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.option);
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const device = yield* Effect.promise(() => phoneCalls.registerDevice(body.value));
        if (typeof device === "string")
          return HttpServerResponse.jsonUnsafe({ error: device }, { status: 400 });
        return HttpServerResponse.jsonUnsafe({ registered: true });
      }),
    ),
    HttpRouter.add(
      "POST",
      RING_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const body = yield* jsonBody(RingBody);
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const { ringId, event } = body.value;
        const known =
          event === "answering"
            ? phoneCalls.answering(ringId)
            : yield* Effect.promise(() => phoneCalls.end(ringId, event));
        return HttpServerResponse.jsonUnsafe({ known });
      }),
    ),
  );
