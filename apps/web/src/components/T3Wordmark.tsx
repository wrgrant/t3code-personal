import type { SVGProps } from "react";

// Personal fork (workbenchBrand): the fork's own mark, a workbench, in place of upstream's T3.
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="14 26 72 56" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
      <path d="M16 40h68a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H16a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2ZM21 50h8v32h-8ZM71 50h8v32h-8ZM29 66h42v5H29ZM56.5 26h14a1.5 1.5 0 0 1 1.5 1.5V40H55V27.5a1.5 1.5 0 0 1 1.5-1.5Z" />
    </svg>
  );
}
