import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PlugIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { PERSONAL_SETTINGS_PATH } from "./defaultTools";

/** The palette's "Default tools…": opens Settings › Personal, where the defaults live. */
export function useDefaultToolsPaletteItem(): CommandPaletteActionItem {
  const gt = useGT();
  const navigate = useNavigate();
  return {
    kind: "action",
    value: "action:default-tools",
    searchTerms: ["default", "tools", "mcp", "servers", "opt-in", "integrations", "personal"],
    title: gt`Default tools…`,
    icon: <PlugIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: PERSONAL_SETTINGS_PATH });
    },
  };
}
