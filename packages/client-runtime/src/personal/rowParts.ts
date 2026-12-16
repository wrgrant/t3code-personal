import type { PersonalRowItemId } from "@t3tools/shared/personal/rowParts";
import { msg } from "gt-i18n";

/**
 * Labels for the fork's thread-row parts (`@t3tools/shared/personal/rowParts`), spread into
 * upstream's `SIDEBAR_ROW_ITEMS` so both editors list them as draggable chips.
 */
export const PERSONAL_SIDEBAR_ROW_ITEMS = [
  {
    id: "age",
    label: msg({ context: "how long ago a thread was active, without its status" })`Time`,
  },
  {
    id: "quietStatus",
    label: msg({ context: "a thread's status drawn as a small icon or dot" })`Quiet status`,
  },
  { id: "divider", label: msg({ context: "a thin vertical line between row items" })`Divider` },
  { id: "openWorkItems", label: msg("Open work items") },
  { id: "pinned", label: msg({ context: "a thread row part: the pin on a pinned thread" })`Pin` },
] as const satisfies ReadonlyArray<{ readonly id: PersonalRowItemId; readonly label: unknown }>;
