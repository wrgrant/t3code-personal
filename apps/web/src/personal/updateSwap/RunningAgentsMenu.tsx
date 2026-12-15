import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useAllThreadShells } from "~/personal/state/useAllThreadShells";
import { runningThreads } from "./updateSwapState";

/** "N agents running" in the update banner opens the list of those agents, each a link to its thread. */
export function RunningAgentsMenu(props: { label: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  // Read only while open: the full shell list changes on every streamed tick.
  const running = runningThreads(useAllThreadShells(open));
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <button
            type="button"
            data-running-agents-trigger
            className="cursor-pointer whitespace-nowrap underline decoration-dotted underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {props.label}
      </MenuTrigger>
      <MenuPopup align="center" className="w-72" data-running-agents-menu>
        {running.length === 0 ? (
          <p className="px-2 py-1.5 text-muted-foreground text-sm">{gt`None running in this window`}</p>
        ) : (
          running.map(({ thread, under, archived }) => (
            <MenuItem
              key={`${thread.environmentId}:${thread.id}`}
              onClick={() => {
                setOpen(false);
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId: thread.environmentId, threadId: thread.id },
                });
              }}
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{thread.title}</span>
                {under !== null || archived ? (
                  <span className="truncate text-muted-foreground text-xs">
                    {under !== null && archived
                      ? gt`Under ${{ under }} · archived`
                      : under !== null
                        ? gt`Under ${{ under }}`
                        : gt`Archived`}
                  </span>
                ) : null}
              </span>
            </MenuItem>
          ))
        )}
      </MenuPopup>
    </Menu>
  );
}
