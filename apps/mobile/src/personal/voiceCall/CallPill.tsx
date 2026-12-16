import { useAtomValue } from "@effect/atom-react";
import { formatCallTime } from "@t3tools/shared/personal/voiceCall";
import { useGT } from "gt-react-native";
import { type ReactElement, useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useOpenThread } from "../../features/threads/thread-inspector-navigation";
import { environmentThreadShells } from "../../state/threads";
import { type ActiveCall, isCallThread, useActiveCall } from "./activeCall";

/**
 * The call pill (README: phoneCallPill), the phone's twin of the desktop's "← David · 3:12": the
 * call's thread and its running time, in the top bar of every screen but the call's own thread.
 * A tap opens the call's thread. Hosts wrap it in `Toolbar.Custom`.
 */
export function usePersonalCallPill(
  here: { readonly environmentId: string; readonly threadId: string } | null,
): ReactElement | null {
  const call = useActiveCall();
  const openThread = useOpenThread();
  if (call === null) return null;
  if (here !== null && isCallThread(call, here.environmentId, here.threadId)) return null;
  return <CallPill call={call} onPress={() => openThread(call.threadRef)} />;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the wall clock changes without any client event
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function CallPill(props: { readonly call: ActiveCall; readonly onPress: () => void }) {
  const gt = useGT();
  const { call } = props;
  // The thread's title now, so a rename during the call shows; the call's own name until it loads.
  const title =
    useAtomValue(environmentThreadShells.threadShellsAtom, (shells) =>
      shells.find((shell) => isCallThread(call, shell.environmentId, shell.id)),
    )?.title ?? call.title;
  const now = useNow(call.startedAt !== null);
  const time = call.startedAt === null ? gt`Calling…` : formatCallTime(now - call.startedAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Call in ${{ title }}, ${{ time }}`}
      accessibilityHint={gt`Opens the call's thread`}
      onPress={props.onPress}
      testID="personal-call-pill"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <View className="h-9 max-w-[180px] flex-row items-center gap-1.5 rounded-full bg-adaptive-emerald-600-400 px-3">
        <SymbolView
          name={{ ios: "phone.fill", android: "smartphone" }}
          size={12}
          tintColorClassName="accent-white"
          type="monochrome"
        />
        <Text className="min-w-0 shrink text-sm font-t3-medium text-white" numberOfLines={1}>
          {title}
        </Text>
        <Text className="text-sm tabular-nums text-white">{`· ${time}`}</Text>
      </View>
    </Pressable>
  );
}
