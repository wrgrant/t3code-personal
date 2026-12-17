import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { type AgentNote, shortNoteId, shortNoteText } from "@t3tools/shared/personal/agentNotes";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAgentRoles } from "../agents/agentRolesStore";
import { loadThreadNotes, threadNotesKey, useThreadNotes } from "./agentNotesStore";
import { notesAskDelay } from "./agentNotes.logic";

const EMPTY: ReadonlyArray<AgentNote> = [];

/**
 * Under a user message in the phone's thread: the desktop's quiet "6 agent notes" line for the
 * notes that rode its turn. It opens to each note's sender, its first line and its id. No
 * notification, no sound. `ThreadFeed.tsx` mounts it under the user bubble.
 */
export function AgentNotesRow(props: {
  readonly scope: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly message: { readonly id: string; readonly createdAt: string };
}) {
  const { environmentId, threadId } = props.scope;
  const { id: messageId, createdAt } = props.message;
  const key = threadNotesKey(environmentId, threadId);
  const entry = useThreadNotes(key);
  // An agent's thread, or one that has had notes, keeps asking about new turns.
  const agent = useAgentRoles()[scopedThreadKey(environmentId, threadId)] !== undefined;
  const notes = entry?.byMessage.get(messageId) ?? EMPTY;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a turn's notes are recorded on the server as it starts, a moment after its message
  useEffect(() => {
    const delay = notesAskDelay({ entry, messageId, createdAt, agent, now: Date.now() });
    if (delay === null) return;
    const timer = setTimeout(() => void loadThreadNotes(environmentId, threadId), delay);
    return () => clearTimeout(timer);
  }, [entry, messageId, createdAt, agent, environmentId, threadId]);

  return <AgentNotesList notes={notes} />;
}

/** The line and, once opened, the notes. Nothing when the turn carried none. */
export function AgentNotesList(props: { readonly notes: ReadonlyArray<AgentNote> }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { notes } = props;
  if (notes.length === 0) return null;
  const summary =
    notes.length === 1 ? gt`1 agent note` : gt`${{ count: String(notes.length) }} agent notes`;
  return (
    <View className="mt-1 items-end pr-0.5" testID="agent-notes-row">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={summary}
        hitSlop={8}
        onPress={() => setExpanded((value) => !value)}
        className="flex-row items-center gap-1"
      >
        <SymbolView name="bubble.left" size={12} tintColorClassName="accent-icon-muted" />
        <Text className="font-t3-medium text-xs text-foreground-secondary">{summary}</Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="mt-1 w-full gap-1" testID="agent-notes-list">
          {notes.map((note) => (
            <View key={note.eventId} className="flex-row items-baseline justify-end gap-1.5">
              <Text numberOfLines={1} className="shrink-0 text-xs text-foreground-secondary">
                {note.senderTitle ?? note.senderLabel ?? note.senderThreadId ?? gt`Outside client`}
              </Text>
              <Text numberOfLines={1} className="shrink text-xs text-foreground">
                {shortNoteText(note.text)}
              </Text>
              <Text className="shrink-0 font-mono text-[10px] text-foreground-muted">
                {shortNoteId(note.eventId).slice(0, 8)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
