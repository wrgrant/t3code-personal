import { useMessages } from "gt-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";

/** A palette thread row's last activity as an age, with the exact time on hover. */
export function ThreadActivityHint({ timestamp }: { readonly timestamp: string }) {
  const nowMinute = useNowMinute();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const label = formatRelativeTimeLabel(timestamp, Date.parse(`${nowMinute}:00.000Z`), messages);
  if (!label) return null;

  return (
    <SharedTooltipTrigger
      label={formatDateTimeTimestamp(timestamp, timestampFormat)}
      render={
        <time
          className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
          dateTime={timestamp}
        />
      }
    >
      {label}
    </SharedTooltipTrigger>
  );
}
