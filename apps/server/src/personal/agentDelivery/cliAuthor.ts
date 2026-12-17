/**
 * `t3 thread send --author <name>` (agentDelivery in the web README): the CLI names its session,
 * and the server reads the author back from the session it issued, never from the text. Only a
 * full-access client outside every thread on this machine can carry one.
 */
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";

export const CLI_AUTHOR_LABEL_PREFIX = "t3 thread cli · author:";
const MAX_AUTHOR_LENGTH = 60;

/** The author as stored: trimmed, lower case, at most 60 characters; undefined when empty. */
export const normalizeAuthor = (author: string): string | undefined => {
  const name = author.trim().toLowerCase().replace(/\s+/gu, "-").slice(0, MAX_AUTHOR_LENGTH);
  return name === "" ? undefined : name;
};

/** The CLI's session label for `--author`; the CLI's usual label without one. */
export const cliAuthorLabel = (author: string | undefined): string | undefined => {
  const name = author === undefined ? undefined : normalizeAuthor(author);
  return name === undefined ? undefined : `${CLI_AUTHOR_LABEL_PREFIX}${name}`;
};

/** The author a CLI session named, if this send came from one outside every thread. */
export const cliAuthorOf = (
  scope: Pick<McpInvocationScope, "client" | "thread">,
): string | undefined => {
  const client = scope.client;
  if (scope.thread !== undefined || client === undefined || client.linked === true) return;
  if (client.access !== "full-access") return;
  if (!client.label.startsWith(CLI_AUTHOR_LABEL_PREFIX)) return;
  return normalizeAuthor(client.label.slice(CLI_AUTHOR_LABEL_PREFIX.length));
};
