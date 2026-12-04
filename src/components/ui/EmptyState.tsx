import type { ReactNode } from "react";
import { BoxIcon, FilterOffIcon } from "@/components/icons";

/**
 * What a list says when it has nothing to show.
 *
 * A sentence alone, left-aligned under a table header, reads as a stray
 * caption — easy to miss, and it leaves the space below it looking broken
 * rather than empty on purpose. Centred under an icon, the same sentence
 * reads as a state the page is in.
 *
 * The icon is not decoration: it says *why* there is nothing. A crossed-out
 * funnel means the filters excluded everything and the data is still there;
 * the plain box means there is genuinely nothing yet. `filtered` picks
 * between them, so no call site has to remember which icon goes with which
 * half of its own ternary.
 */
export function EmptyState({
  filtered = false,
  icon,
  compact = false,
  children,
}: {
  /** The list is empty because of a search or filter, not because nothing exists. */
  filtered?: boolean;
  /** Overrides both defaults, for a list whose subject has an icon of its own. */
  icon?: ReactNode;
  /** Less vertical room, for a popover or a dialog rather than a page. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center gap-3 px-4 text-center ${
        compact ? "py-8" : "py-14"
      }`}
    >
      <span
        className={`flex items-center justify-center rounded-full bg-black/[.04] text-muted dark:bg-white/[.06] ${
          compact ? "size-10 [&>svg]:size-5" : "size-12 [&>svg]:size-6"
        }`}
      >
        {icon ?? (filtered ? <FilterOffIcon /> : <BoxIcon />)}
      </span>
      <p className="max-w-md text-sm text-balance text-muted">{children}</p>
    </div>
  );
}
