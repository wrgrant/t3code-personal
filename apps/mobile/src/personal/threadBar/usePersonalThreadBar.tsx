import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { StackActions, useNavigation } from "@react-navigation/native";
import type { SFSymbol } from "expo-symbols";
import { useGT, useMessages } from "gt-react-native";

import type { ReactElement } from "react";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { Toolbar } from "../../components/ui/Toolbar";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentThreadShells } from "../../state/threads";
import { shellRowContent } from "../rowParts/shellStatus";
import { usePersonalCallPill } from "../voiceCall/CallPill";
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
): {
  readonly actions: [];
  readonly menus: Array<AppBarMenu>;
  readonly trailing?: ReactElement;
} | null {
  const gt = useGT();
  const navigation = useNavigation();
  const m = useMessages();
  const callPill = usePersonalCallPill(
    thread === undefined ? null : { environmentId: thread.environmentId, threadId: thread.id },
  );
  // A string, so the header renders again only when the running set changes, not on every tick.
  const serialized = useAtomValue(environmentThreadShells.threadShellsAtom, (shells) =>
    thread === undefined
      ? EMPTY
      : JSON.stringify(
          runningChildren(
            { environmentId: thread.environmentId, threadId: thread.id },
            shells,
            (shell) => shellRowContent(shell, m, false),
          ),
        ),
  );
  const now = useNowMinuteMs(serialized !== EMPTY);
  if (!PERSONAL_THREAD_BAR) return null;
  const children = JSON.parse(serialized) as ReadonlyArray<RunningChild>;
  const menus: Array<AppBarMenu> = [];
  if (children.length > 0) {
    const running = children.filter((child) => child.mark === "working").length;
    const needsYou = children.some((child) => child.mark === "needsYou");
    const words = { needsYou: gt`needs you`, working: gt`working`, done: gt`done` };
    menus.push({
      title: gt`Subagents`,
      icon: {
        ios: (children.length <= 50 ? `${children.length}.circle` : "person.2") as SFSymbol,
        android: "build",
      },
      status: needsYou ? gt`Needs you` : gt`${running} running`,
      items: children.map((child) => ({
        id: `${child.environmentId}:${child.threadId}`,
        title: child.title,
        // A system menu draws its symbols in one color, so the mark's word rides in the subtitle.
        icon:
          child.icon ??
          (child.mark === "working" ? "circle.fill" : child.mark === "done" ? "circle" : undefined),
        subtitle: [
          words[child.mark],
          child.provider,
          child.model,
          child.mark === "working" ? formatRunning(child.startedAt, now) : null,
        ]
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
  return {
    actions: [],
    menus,
    // UIKit lays trailing items out from the edge inward: the pill sits nearest the title.
    ...(callPill ? { trailing: <Toolbar.Custom>{callPill}</Toolbar.Custom> } : {}),
  };
}
