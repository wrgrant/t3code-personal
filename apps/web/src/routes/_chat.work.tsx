import { createFileRoute } from "@tanstack/react-router";

import { WorkPage } from "~/personal/work/WorkPage";
import { workSearchFromUrl } from "~/personal/work/workSearch";

export const Route = createFileRoute("/_chat/work")({
  validateSearch: workSearchFromUrl,
  component: WorkPage,
});
