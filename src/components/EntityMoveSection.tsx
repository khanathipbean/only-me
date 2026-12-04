import type { ReactNode } from "react";
import { ConfirmForm } from "@/components/ConfirmForm";
import { SubmitButton } from "@/components/SubmitButton";
import { Select } from "@/components/ui/Select";
import { MoveIcon } from "@/components/icons";
import { labelClass } from "@/lib/ui";

/**
 * Moving one entity somewhere else, rendered in the foot of its Edit dialog.
 *
 * Duplicate, Archive, Restore and Delete used to sit beside it under a
 * "Manage" heading; they are now items in the row's own "⋮" menu, where the
 * rest of the row's actions live (see `RowMenuActions`). Move stayed behind
 * for a reason the others do not share: it needs a field answered before it
 * can run, and a menu item has nowhere to put one.
 *
 * It is a sibling of the edit form, never a child: `ConfirmForm` renders a
 * `<form>`, and a form nested in another form is invalid HTML that browsers
 * silently drop — the button would simply do nothing.
 */
export function EntityMoveSection({
  moveLabel,
  moveFieldName,
  moveOptions,
  movePlaceholder,
  moveAction,
  moveConfirm,
  moveError,
  trailing,
}: {
  moveLabel: string;
  moveFieldName: string;
  /** Empty where there is nowhere to move to — the whole section goes, and
   *  only the dialog's own Cancel and Save are left. */
  moveOptions: { value: string; label: string }[];
  movePlaceholder: string;
  moveAction: (formData: FormData) => void;
  moveConfirm: string;
  moveError?: string;
  /** The edit form's own Cancel and Save. They live here so both sit on one
   * line, which they cannot do inside the form itself while Move is a
   * separate `<form>` beside it. */
  trailing?: ReactNode;
}) {
  return (
    <section className="mt-6 flex flex-col gap-4 border-t border-border pt-5">
      {moveError && (
        <p
          role="alert"
          className="rounded-md bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-900/40 dark:text-red-300"
        >
          {moveError}
        </p>
      )}

      {moveOptions.length > 0 && (
        <ConfirmForm action={moveAction} confirmMessage={moveConfirm}>
          <div className="flex flex-wrap items-end gap-3">
            <label className={`${labelClass} max-w-sm flex-1`}>
              {moveLabel}
              <Select
                name={moveFieldName}
                defaultValue=""
                required
                options={[{ value: "", label: movePlaceholder }, ...moveOptions]}
                ariaLabel={moveLabel}
              />
            </label>
            <SubmitButton variant="secondary" pendingLabel="Moving…">
              <MoveIcon />
              Move
            </SubmitButton>
          </div>
        </ConfirmForm>
      )}

      {trailing && <div className="flex items-center justify-end gap-2">{trailing}</div>}
    </section>
  );
}
