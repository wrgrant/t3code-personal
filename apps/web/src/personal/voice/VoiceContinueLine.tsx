import { continuingSummary } from "@t3tools/shared/personal/voiceMarkers";
import { useGT } from "gt-react";
import { CornerDownRightIcon } from "lucide-react";

export { withoutVoiceMarkers } from "@t3tools/shared/personal/voiceMarkers";

/**
 * Under a Fast answers reply that ended with `[[continue: the task]]` (README: voiceCall › Fast answers):
 * the muted "Continuing: …" line, one line, in place of the marker. Nothing for any other reply.
 * `TimelineAssistantRows.tsx` mounts it under the reply.
 */
export function VoiceContinueLine(props: {
  readonly item: { readonly type: string; readonly text?: string } | undefined;
}) {
  const gt = useGT();
  const { item } = props;
  const summary =
    item?.type === "assistant_message" && item.text !== undefined
      ? continuingSummary(item.text)
      : null;
  if (summary === null) return null;
  return (
    <div
      className="mt-1 flex min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground"
      data-testid="voice-continue-line"
    >
      <CornerDownRightIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{gt`Continuing: ${{ task: summary }}`}</span>
    </div>
  );
}
