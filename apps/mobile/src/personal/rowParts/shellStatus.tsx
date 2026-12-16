import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMessages } from "gt-react-native";

import { threadRowStatusLabel } from "../../features/threads/thread-list-items";
import {
  resolveThreadListRowStatus,
  threadHasUnseenCompletion,
} from "../../features/threads/threadList";
import { staleThreadRowEnvironmentIdsAtom } from "../../state/threads";
import { type PersonalRowContent, personalRowContent, QuietStatus } from "./rowParts";

type Messages = ReturnType<typeof useMessages>;

/**
 * A thread's quiet status from its shell, by the thread rows' own rules (`thread-list-items`): its
 * row status, and whether a finished turn is unseen. For lists that hold threads but not thread
 * rows: the Agents section and the thread bar's children.
 */
export function shellRowContent(
  shell: EnvironmentThreadShell,
  m: Messages,
  syncing: boolean,
): PersonalRowContent {
  const status = resolveThreadListRowStatus(shell);
  const unread = status === "ready" && threadHasUnseenCompletion(shell) && !syncing;
  const entry = threadRowStatusLabel(status, {
    goalActive: shell.goal?.status === "active",
    unread,
  });
  return personalRowContent(
    shell,
    status,
    entry && { ...entry, label: entry.label === null ? null : m(entry.label) },
    unread,
  );
}

/** The thread rows' quiet status mark for one thread shell. */
export function ShellQuietStatus(props: { readonly shell: EnvironmentThreadShell }) {
  const m = useMessages();
  const syncing = useAtomValue(staleThreadRowEnvironmentIdsAtom, (ids) =>
    ids.has(props.shell.environmentId),
  );
  return (
    <QuietStatus
      personal={shellRowContent(props.shell, m, syncing)}
      environmentId={props.shell.environmentId}
    />
  );
}
