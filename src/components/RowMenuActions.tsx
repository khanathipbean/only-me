import type { ReactNode } from "react";
import { ConfirmForm } from "@/components/ConfirmForm";
import { ArchiveIcon, CopyIcon, RestoreIcon, TrashIcon } from "@/components/icons";
import { rowMenuItemClass } from "@/lib/ui";

/**
 * The CRUD items a row's "⋮" menu offers, below Edit and Open.
 *
 * These used to sit in the footer of each row's *edit* dialog, which put
 * three decisions in one place that were never the same decision: filling a
 * form in, and throwing the thing away. They are actions on the row, so they
 * belong where the row's other actions are. Each one still asks before it
 * runs — the confirmation is the only step between the menu and the deed.
 *
 * Every item is its own `<form>`, because a server action needs one and
 * `RowActions` is a client component that cannot build it on the page's
 * behalf. The pages hand this over as `extraItems`.
 *
 * One component rather than the same twenty lines on ten pages: the order of
 * the items, the icon each carries and the red on Delete are decisions about
 * the whole app, and this is where they are made once.
 */
export function RowMenuActions({
  duplicateAction,
  duplicateConfirm,
  archiveAction,
  archiveConfirm,
  restoreAction,
  restoreConfirm,
  deleteAction,
  deleteConfirm,
  isArchived = false,
  leading,
}: {
  duplicateAction?: (formData: FormData) => void;
  duplicateConfirm?: string;
  archiveAction?: (formData: FormData) => void;
  archiveConfirm?: string;
  restoreAction?: (formData: FormData) => void;
  restoreConfirm?: string;
  deleteAction?: (formData: FormData) => void;
  deleteConfirm?: string;
  /** Which of archive/restore to offer: a row shows the one it can do. */
  isArchived?: boolean;
  /** The page's own items, above these — a round's Close and Reopen, say.
   * Style them with `rowMenuItemClass` so they match. */
  leading?: ReactNode;
}) {
  return (
    <>
      {leading}

      {duplicateAction && (
        <ConfirmForm action={duplicateAction} confirmMessage={duplicateConfirm ?? "Duplicate this?"}>
          <button type="submit" role="menuitem" className={rowMenuItemClass}>
            <CopyIcon />
            Duplicate
          </button>
        </ConfirmForm>
      )}

      {isArchived
        ? restoreAction && (
            <ConfirmForm action={restoreAction} confirmMessage={restoreConfirm ?? "Restore this?"}>
              <button type="submit" role="menuitem" className={rowMenuItemClass}>
                <RestoreIcon />
                Restore
              </button>
            </ConfirmForm>
          )
        : archiveAction && (
            <ConfirmForm action={archiveAction} confirmMessage={archiveConfirm ?? "Archive this?"}>
              <button type="submit" role="menuitem" className={rowMenuItemClass}>
                <ArchiveIcon />
                Archive
              </button>
            </ConfirmForm>
          )}

      {deleteAction && (
        <ConfirmForm
          action={deleteAction}
          confirmMessage={deleteConfirm ?? "Delete this? This cannot be undone."}
          variant="danger"
        >
          {/* Red on the word and the glyph, and a separating rule above it:
              it is the one item here that nothing undoes, and it sits at the
              end where a mis-aimed click is least likely to land on it. */}
          <button
            type="submit"
            role="menuitem"
            className={`${rowMenuItemClass} mt-1 border-t border-border pt-2.5 text-red-600 hover:bg-red-600/10 dark:text-red-400 [&>svg]:text-red-600 dark:[&>svg]:text-red-400`}
          >
            <TrashIcon />
            Delete
          </button>
        </ConfirmForm>
      )}
    </>
  );
}
