import type { ThreadNotificationKind } from "~/components/ThreadNotificationCoordinator.logic";

/** Only threads that need you pop up or chime; a finished thread just shows its dot. */
export const notifiesPersonally = (kind: ThreadNotificationKind): boolean => kind !== "completion";
