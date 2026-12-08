import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlugIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { openDefaultTools } from "./defaultTools";

/** The palette's "Default tools…": the MCP servers every thread gets unless it switches them. */
export function useDefaultToolsPaletteItem(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem {
  const gt = useGT();
  return {
    kind: "action",
    value: "action:default-tools",
    searchTerms: ["default", "tools", "mcp", "servers", "opt-in", "integrations"],
    title: gt`Default tools…`,
    icon: <PlugIcon className={ITEM_ICON_CLASS} />,
    // The open thread's environment keeps the defaults it runs with; without one, the first fork server.
    run: async () => openDefaultTools(threadRef?.environmentId ?? null),
  };
}
