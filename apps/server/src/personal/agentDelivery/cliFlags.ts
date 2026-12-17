/**
 * The fork's flags on `t3 thread send`: `--author` (`cliAuthor.ts`) and `--delivery`, the same
 * choice an agent's `t3_thread_send` has. `cli/thread.ts` spreads them into the command's flags,
 * its session options (`sendLabel`) and the send's input (`sendInput`).
 */
import * as Option from "effect/Option";
import { Flag } from "effect/cli";

import { cliAuthorLabel } from "./cliAuthor.ts";

export const personalSendFlags = {
  author: Flag.String("author").pipe(
    Flag.withDescription(
      "Who the message is from: `william` when you type it yourself, or a script's name such as sync-upstream.",
    ),
    Flag.optional,
  ),
  delivery: Flag.Literals("delivery", ["now", "routine", "fyi"]).pipe(
    Flag.withDescription(
      "now (the default) starts or queues a turn; routine rides the thread's next turn; fyi is filed without one.",
    ),
    Flag.optional,
  ),
};

interface PersonalSendFlags {
  readonly author: Option.Option<string>;
  readonly delivery: Option.Option<"now" | "routine" | "fyi">;
}

/** The CLI session's label for `--author`; none keeps the CLI's usual one. */
export const sendLabel = (flags: PersonalSendFlags): { readonly clientLabel?: string } => {
  const label = cliAuthorLabel(Option.getOrUndefined(flags.author));
  return label === undefined ? {} : { clientLabel: label };
};

/** The `t3_thread_send` fields the flags add. */
export const sendInput = (flags: PersonalSendFlags) =>
  Option.match(flags.delivery, {
    onNone: () => ({}),
    onSome: (delivery) => ({ delivery }),
  });
