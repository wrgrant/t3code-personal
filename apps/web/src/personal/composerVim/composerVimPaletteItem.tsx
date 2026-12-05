import { useGT } from "gt-react";
import { KeyboardIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { toastManager } from "~/components/ui/toast";
import { toggleComposerVim, useComposerVimStore } from "./composerVimStore";

/** "Toggle composer vim mode", checked while it is on. */
export function useComposerVimPaletteItem(): CommandPaletteActionItem {
  const gt = useGT();
  const enabled = useComposerVimStore((state) => state.enabled);
  return {
    kind: "action",
    value: "action:toggle-composer-vim",
    searchTerms: ["vim", "composer", "normal", "mode", "keys", "toggle"],
    title: gt`Toggle composer vim mode`,
    icon: <KeyboardIcon className={ITEM_ICON_CLASS} />,
    checked: enabled,
    run: async () => {
      const on = toggleComposerVim();
      toastManager.add({
        type: "info",
        title: on ? gt`Composer vim mode on` : gt`Composer vim mode off`,
        description: on ? gt`Esc for normal mode; i, a, A, I or o to type.` : undefined,
        timeout: 3_000,
      });
    },
  };
}
