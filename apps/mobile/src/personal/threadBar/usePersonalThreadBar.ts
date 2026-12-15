import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { StackActions, useNavigation } from "@react-navigation/native";
import type { SFSymbol } from "expo-symbols";
import { useGT } from "gt-react-native";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentThreadShells } from "../../state/threads";
import { formatRunning, type RunningChild, runningChildren } from "./runningChildren";

/**
 * The phone thread view's top-right bar (README: phoneThreadBar): a subagents button counting the
 * thread's running children, with a menu that opens each, in place of upstream's files, terminal
 * and git pill. Nothing running shows nothing but upstream's More menu, when it has items.
 */
export const PERSONAL_THREAD_BAR = true;

const EMPTY = "[]";

export function usePersonalThreadBar(
  thread: EnvironmentThreadShell | undefined,
  activityMenu: AppBarMenu | null | undefined,
): { readonly actions: []; readonly menus: Array<AppBarMenu> } | null {
  const gt = useGT();
  const navigation = useNavigation();
  // A string, so the header renders again only when the running set changes, not on every tick.
  const serialized = useAtomValue(environmentThreadShells.threadShellsAtom, (shells) =>
    thread === undefined
      ? EMPTY
      : JSON.stringify(
          runningChildren({ environmentId: thread.environmentId, threadId: thread.id }, shells),
        ),
  );
  const now = useNowMinuteMs(serialized !== EMPTY);
  if (!PERSONAL_THREAD_BAR) return null;
  const children = JSON.parse(serialized) as ReadonlyArray<RunningChild>;
  const menus: Array<AppBarMenu> = [];
  if (children.length > 0) {
    menus.push({
      title: gt`Running subagents`,
      icon: {
        ios: (children.length <= 50 ? `${children.length}.circle` : "person.2") as SFSymbol,
        android: "build",
      },
      status: gt`${children.length} running`,
      items: children.map((child) => ({
        id: `${child.environmentId}:${child.threadId}`,
        title: child.title,
        subtitle: [child.provider, child.model, formatRunning(child.startedAt, now), child.state]
          .filter(Boolean)
          .join(" · "),
        onPress: () =>
          navigation.dispatch(
            StackActions.push("Thread", {
              environmentId: child.environmentId,
              threadId: child.threadId,
            }),
          ),
      })),
    });
  }
  if (activityMenu) menus.push(activityMenu);
  return { actions: [], menus };
}
