// Personal fork (README: personalApp): the signed app attaches to this launchd server as its local
// environment, signing in with tokens derived from a secret the server tool shares with both.
// Only the secret: without desktopBootstrapToken the server isn't treated as desktop-supervised.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

export const SECRET_FILE_ENV = "T3_PERSONAL_SERVER_SECRET_FILE";

/** The secret, or undefined when the variable is unset (every build but the live server). */
export const attachedDesktopBootstrapSecret = Effect.gen(function* () {
  const file = yield* Config.String(SECRET_FILE_ENV).pipe(Config.option);
  const path = Option.getOrUndefined(file)?.trim();
  if (!path) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const secret = (yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""))).trim();
  if (secret.length === 0) {
    yield* Effect.logWarning("personal desktop bootstrap secret is missing or empty", { path });
    return undefined;
  }
  return secret;
}).pipe(Effect.withSpan("personal.attachedDesktopBootstrapSecret"));
