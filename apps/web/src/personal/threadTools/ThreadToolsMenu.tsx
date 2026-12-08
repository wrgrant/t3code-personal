import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlugIcon } from "lucide-react";
import { toastManager } from "~/components/ui/toast";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "~/components/chat/ComposerControl";
import { useComposerMenuProps } from "~/components/chat/composerEventScope";
import { useComposerMenuState } from "~/components/chat/useComposerMenuState";
import { useThreadShell } from "~/state/entities";
import { openDefaultTools } from "./defaultTools";
import { type ThreadToolSwitch, useThreadToolSwitches } from "./useThreadToolSwitches";

/** The composer's switch list for the MCP servers this thread's agent gets. */
export function ThreadToolsMenu(props: {
  threadRef: ScopedThreadRef | null;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  const gt = useGT();
  const size = props.size ?? "sm";
  const thread = useThreadShell(props.threadRef);
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const switches = useThreadToolSwitches(thread, open);
  const menuProps = useComposerMenuProps();
  if (thread === null) return null;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={size}
            className="shrink-0"
            aria-label={gt`Thread tools`}
            data-thread-tools-trigger
          />
        }
      >
        <ComposerControlIcon icon={PlugIcon} size={size} />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-80" {...menuProps}>
        <MenuGroup>
          <MenuGroupLabel>{gt`Thread tools`}</MenuGroupLabel>
          {switches.servers.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground text-sm">{switches.empty}</p>
          ) : (
            switches.servers.map((server) => (
              <MenuCheckboxItem
                key={server.name}
                variant="switch"
                checked={server.enabled}
                disabled={switches.disabled}
                closeOnClick={false}
                onCheckedChange={(on) => {
                  switches.toggle(server.name, on).catch((error: unknown) => {
                    toastManager.add({
                      type: "error",
                      title: gt`Could not change tools`,
                      description: error instanceof Error ? error.message : String(error),
                    });
                  });
                }}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{server.name}</span>
                  <span className="truncate text-muted-foreground text-xs">
                    <SwitchSource server={server} />
                    {server.summary ? ` · ${server.summary}` : ""}
                  </span>
                </span>
              </MenuCheckboxItem>
            ))
          )}
        </MenuGroup>
        {switches.status ? (
          <p className="px-2 pt-1 pb-1.5 text-muted-foreground text-xs">{switches.status}</p>
        ) : null}
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            setOpen(false);
            openDefaultTools(props.threadRef?.environmentId ?? null);
          }}
        >
          {gt`Default tools…`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** "Default · on", "Default · opt-in", or "Override" when this thread has its own switch. */
function SwitchSource({ server }: { server: ThreadToolSwitch }) {
  const gt = useGT();
  if (server.overridden) {
    return (
      <span className="font-medium text-foreground/80" data-tool-source="override">
        {server.optIn ? gt`Override · default off` : gt`Override · default on`}
      </span>
    );
  }
  return (
    <span data-tool-source="default">{server.optIn ? gt`Default · opt-in` : gt`Default`}</span>
  );
}
