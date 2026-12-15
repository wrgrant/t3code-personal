import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { requestUrl } from "../../requestUrl.ts";
import {
  ASSETS_ROUTE,
  MANIFEST_ROUTE,
  assetResponse,
  manifestResponse,
  storeRoot,
  type UpdatesResponse,
} from "./format.ts";

/**
 * The phone app's over-the-air updates (README: phoneBuild). No sign-in: expo-updates sends no
 * T3 credentials, and every manifest is signed with a key the server never holds, so the phone
 * runs only what the publish script on this Mac signed. The bundle is the public fork's code.
 */
const toResponse = (response: UpdatesResponse) => {
  const { "content-type": contentType, ...headers } = response.headers;
  if (response.status === 204) return HttpServerResponse.empty({ status: 204, headers });
  const options = { status: response.status, headers, ...(contentType ? { contentType } : {}) };
  return typeof response.body === "string"
    ? HttpServerResponse.text(response.body, options)
    : HttpServerResponse.uint8Array(response.body, options);
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const root = storeRoot((yield* ServerConfig.ServerConfig).stateDir);

    const manifest = HttpRouter.add(
      "GET",
      MANIFEST_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = Option.match(requestUrl(request), {
          onNone: () => new URLSearchParams(),
          onSome: (url) => url.searchParams,
        });
        const response = yield* Effect.promise(() =>
          manifestResponse(root, request.headers, query),
        );
        return toResponse(response);
      }),
    );

    const assets = HttpRouter.add(
      "GET",
      `${ASSETS_ROUTE}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
        const suffix = url.value.pathname.slice(`${ASSETS_ROUTE}/`.length);
        return toResponse(yield* Effect.promise(() => assetResponse(root, suffix)));
      }),
    );

    return Layer.mergeAll(manifest, assets);
  }),
);
