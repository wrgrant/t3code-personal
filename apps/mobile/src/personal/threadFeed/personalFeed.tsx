import type { EnvironmentId } from "@t3tools/contracts";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { withWilliamsOwn } from "@t3tools/shared/personal/agentNotes";
import { continuingSummary } from "@t3tools/shared/personal/voiceMarkers";
import { useGT } from "gt-react-native";
import { useEffect } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { loadThreadNotes, threadNotesKey, useThreadNotes } from "../agentNotes/agentNotesStore";

export { withoutVoiceMarkers } from "@t3tools/shared/personal/voiceMarkers";

/**
 * The fork's hooks into the phone's thread feed (`ThreadFeed.tsx`): William's own CLI sends,
 * read from the notes route the desktop reads, and Fast answers' "Continuing: …" line.
 */

/** Upstream's message presentation, with William's own CLI sends shown as his, not "Agent". */
export function presentMessage(
  message: Parameters<typeof resolveUserMessagePresentation>[0] & { readonly id: string },
  williamMessageIds: ReadonlySet<string> | undefined,
) {
  return withWilliamsOwn(resolveUserMessagePresentation(message), message.id, williamMessageIds);
}

/** The messages William sent himself from the CLI in this thread, once the notes route answers. */
export function useWilliamMessageIds(
  environmentId: EnvironmentId,
  threadId: string,
): ReadonlySet<string> | undefined {
  const entry = useThreadNotes(threadNotesKey(environmentId, threadId));
  const asked = entry?.fetchedAt != null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- which messages are William's comes from the server's notes route, even when every user message folds
  useEffect(() => {
    if (!asked) void loadThreadNotes(environmentId, threadId);
  }, [asked, environmentId, threadId]);
  return entry?.williamMessageIds;
}

/**
 * Under a Fast answers reply that ended with `[[continue: the task]]` (README: voiceCall › Fast answers):
 * the muted one-line "Continuing: …" in place of the marker. Nothing for any other reply.
 */
export function VoiceContinueLine(props: { readonly text: string }) {
  const gt = useGT();
  const summary = continuingSummary(props.text);
  if (summary === null) return null;
  return (
    <Text
      numberOfLines={1}
      className="mt-1 text-xs text-foreground-muted"
      testID="voice-continue-line"
    >
      {gt`Continuing: ${{ task: summary }}`}
    </Text>
  );
}
