import type { ReactNode } from "react";
import { InfoIcon } from "@/components/icons";
import { Tooltip } from "@/components/ui/Tooltip";

/**
 * A small "i" beside a heading or a figure, holding an aside on hover.
 *
 * For the sentence that explains why something is the way it is — what a
 * count is counted from, what a list leaves out. That sentence is worth
 * having and is not worth a paragraph of its own: printed under the table it
 * is read once and skipped forever after, while taking a line of the page
 * from everybody who already knows.
 *
 * Sized to a line of `text-sm` rather than the usual `IconButton` square: a
 * box taller than the text beside it centres on itself, not on that text's
 * optical centre, and sits visibly low.
 */
export function InfoHint({
  label,
  ariaLabel,
  className = "inline-flex items-center self-center",
}: {
  /** What the tooltip says. A node, so a breakdown can go here too. */
  label: ReactNode;
  /** What a screen reader announces — the question this answers, not "info". */
  ariaLabel: string;
  className?: string;
}) {
  return (
    <Tooltip label={label} className={className}>
      <button
        type="button"
        aria-label={ariaLabel}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted outline-none transition-colors hover:bg-black/[.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand dark:hover:bg-white/[.08]"
      >
        <InfoIcon className="size-4" />
      </button>
    </Tooltip>
  );
}
