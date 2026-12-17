import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import { CheckIcon, PlugIcon } from "lucide-react";
import { ITEM_ICON_CLASS, type CommandPaletteGroup } from "~/components/CommandPalette.logic";
import { useThreadToolSwitches } from "~/personal/threadTools/useThreadToolSwitches";

export const THREAD_TOOLS_GROUP = "thread-tools";

export function useCommandPaletteThreadTools(
  thread: EnvironmentThreadShell | null,
  visible: boolean,
) {
  const gt = useGT();
  const switches = useThreadToolSwitches(thread, visible);
  const groups: ReadonlyArray<CommandPaletteGroup> = [
    {
      value: THREAD_TOOLS_GROUP,
      label: gt`MCP servers in this thread`,
      items: switches.servers.map((server) => ({
        kind: "action",
        value: `${THREAD_TOOLS_GROUP}:${server.name}`,
        title: server.label,
        description: server.pending
          ? server.enabled
            ? gt`On from the next turn`
            : gt`Off from the next turn`
          : server.overridden
            ? server.enabled
              ? gt`On · override`
              : gt`Off · override`
            : server.enabled
              ? gt`On · default`
              : gt`Off · default`,
        searchTerms: [server.name, server.label, server.source],
        icon: <PlugIcon className={ITEM_ICON_CLASS} />,
        titleTrailingContent: server.enabled ? (
          <CheckIcon aria-hidden className={ITEM_ICON_CLASS} />
        ) : null,
        checked: server.enabled,
        disabled: switches.disabled,
        keepOpen: true,
        run: () => switches.toggle(server.name, !server.enabled),
      })),
    },
  ];
  const status = switches.hasPending ? gt`Applies on the next turn` : null;
  return { groups, status, empty: switches.empty };
}
