import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ListTodoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { WORK_PATH } from "./workSearch";

/**
 * The sidebar's quiet way to the Work page: an icon in the utility row beside Pull requests and
 * Issues, drawn by the row's own item so it matches. No count: the page is for looking things up.
 */
export function WorkNavItem(props: {
  Item: (props: { icon: ReactNode; label: string; onClick: () => void }) => ReactNode;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <props.Item
      icon={<ListTodoIcon />}
      label={gt({ context: "sidebar link to work items across every thread" })`Work`}
      onClick={() => {
        props.onNavigate();
        void navigate({ to: WORK_PATH });
      }}
    />
  );
}
