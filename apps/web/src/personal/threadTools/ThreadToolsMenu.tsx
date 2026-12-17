import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ClockIcon, PlugIcon } from "lucide-react";
import { toastManager } from "~/components/ui/toast";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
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
import {
  type NativeProvider,
  nativeProvider,
  PERSONAL_SETTINGS_PATH,
  PROVIDER_LABELS,
  upfrontFor,
} from "./defaultTools";
import { CostSummary, costPart, HoverText, ServerCost, useDescribeSize } from "./ToolCost";
import { useThreadToolSwitches } from "./useThreadToolSwitches";

/** The composer's switch list for the MCP servers this thread's agent gets, with their cost. */
export function ThreadToolsMenu(props: {
  threadRef: ScopedThreadRef | null;
  /** The thread's provider driver (`claudeAgent`, `codex`, …): sizes are what it pays. */
  provider?: string;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const size = props.size ?? "sm";
  const thread = useThreadShell(props.threadRef);
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const switches = useThreadToolSwitches(thread, open);
  const menuProps = useComposerMenuProps();
  const describeSize = useDescribeSize();
  const lockedText = (providers: ReadonlyArray<NativeProvider>) =>
    gt`Set in ${{ providers: providers.map((p) => PROVIDER_LABELS[p]).join(" and ") }}’s config; can’t switch off here`;
  if (thread === null) return null;

  const provider = nativeProvider(props.provider);
  // A server only other providers load from their own config is not in this session: its switch
  // would do nothing and its size would inflate the total. T3's own servers reach every provider.
  const rows = switches.servers.filter(
    (row) =>
      row.providers.length === 0 ||
      (provider === null ? row.locked.length === 0 : row.providers.includes(provider)),
  );
  // T3's own server is always on and not switchable here, but its tools fill the prompt too.
  const onServers = [
    ...switches.fixed
      .filter((server) => server.id === "t3-code" || server.size !== null)
      .map((server) => ({ id: server.id, label: server.label, size: server.size, own: true })),
    ...rows
      .filter((row) => row.enabled)
      .map((row) => ({ id: row.name, label: row.label, size: row.size, own: false })),
  ];
  const parts = onServers.flatMap((server) =>
    server.size === null
      ? []
      : [costPart({ id: server.id, label: server.label, size: server.size }, provider, server.own)],
  );
  const max = Math.max(0, ...rows.map((row) => row.size?.tokens ?? 0));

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
      <MenuPopup align="start" className="w-88" {...menuProps}>
        <div className="space-y-2 px-2 pt-1.5 pb-2" data-thread-tools-header>
          <p className="font-medium text-muted-foreground text-xs">{gt`Thread tools`}</p>
          {switches.listed ? (
            <CostSummary parts={parts} unknown={onServers.length - parts.length} />
          ) : null}
          {switches.hasPending ? (
            <p
              className="flex items-center gap-1.5 text-muted-foreground text-xs"
              data-thread-tools-pending
            >
              <ClockIcon className="size-3" aria-hidden />
              {gt`Applies on the next turn`}
            </p>
          ) : null}
        </div>
        <MenuGroup>
          {rows.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground text-sm">{switches.empty}</p>
          ) : (
            rows.map((row) => (
              <MenuCheckboxItem
                key={row.name}
                variant="switch"
                checked={row.enabled}
                disabled={switches.disabled || row.locked.length > 0}
                closeOnClick={false}
                // One column for the switch; the text gives way and truncates.
                className="grid-cols-[minmax(0,1fr)_auto] [&>span:first-child]:min-w-0"
                data-thread-tool={row.name}
                onCheckedChange={(on) => {
                  switches.toggle(row.name, on).catch((error: unknown) => {
                    toastManager.add({
                      type: "error",
                      title: gt`Could not change tools`,
                      description: error instanceof Error ? error.message : String(error),
                    });
                  });
                }}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <HoverText
                    label={[
                      row.label,
                      row.locked.length > 0 ? lockedText(row.locked) : row.source,
                      row.overridden ? gt`this thread only` : "",
                      row.pending ? gt`next turn` : "",
                    ]
                      .filter((part) => part.length > 0)
                      .join(" · ")}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{row.label}</span>
                      <span
                        className="truncate text-muted-foreground text-xs"
                        data-tool-locked={row.locked.length > 0 ? "true" : undefined}
                      >
                        {row.locked.length > 0 ? lockedText(row.locked) : row.source}
                        {row.overridden ? (
                          <span className="text-foreground/80" data-tool-source="override">
                            {` · ${gt`this thread only`}`}
                          </span>
                        ) : null}
                        {row.pending ? (
                          <span className="text-foreground/80" data-tool-pending>
                            {` · ${gt`next turn`}`}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </HoverText>
                  <ServerCost
                    className="w-24"
                    size={row.size}
                    upfront={row.size === null ? null : upfrontFor(row.size, provider, false)}
                    max={max}
                    on={row.enabled}
                    title={describeSize(row.size, provider)}
                    unknown={gt`unknown`}
                  />
                </span>
              </MenuCheckboxItem>
            ))
          )}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            setOpen(false);
            void navigate({ to: PERSONAL_SETTINGS_PATH });
          }}
        >
          {gt`Default tools…`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
