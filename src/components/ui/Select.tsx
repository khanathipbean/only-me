"use client";

import {
  Fragment,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ChevronRightIcon } from "@/components/icons";

export type SelectOption = {
  value: string;
  label: string;
  /** A heading to draw above this option and the run that follows it.
   *  Options carrying the same `group` must sit together in the array —
   *  the heading is drawn where the value changes, so the order in the list
   *  is the order on screen and nothing has to be sorted here. */
  group?: string;
};

/** Past this many options, the list grows a filter box. Below it, a filter is
 *  one more thing standing between the click and the choice; above it,
 *  scanning stops working — a project's Requirement picker runs to dozens of
 *  names that all start the same way. */
const SEARCHABLE_FROM = 8;

/** Past this the list stops reading as a dropdown and starts reading as a
 *  panel pasted over the page. Long labels wrap inside it instead. */
const CONTENT_MAX_WIDTH = 384;

/**
 * A dropdown with an option list we actually control. A native `<select>`
 * hands its open list to the OS, so its corners, row height and highlight
 * can't be reached from CSS at all.
 *
 * When `name` is given, the submitted control is a real (visually hidden)
 * `<select>` rather than a hidden `<input>`. That matters for two reasons:
 * `required` still participates in constraint validation (hidden inputs are
 * barred from it), and the change event it dispatches genuinely comes from a
 * SELECT — which is exactly what FilterForm keys off to apply filters
 * immediately, so that stays working untouched. It's positioned over the same
 * box as the trigger (not `display: none`) so a browser's "please select an
 * item" bubble still has somewhere to point.
 */
export function Select({
  options,
  value,
  defaultValue,
  onChange,
  name,
  required,
  disabled,
  ariaLabel,
  leadingIcon,
  autoWidth = false,
  className = "",
}: {
  options: SelectOption[];
  /** Controlled mode. Omit to let the component own the value. */
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  /** Renders the hidden native select, so the value takes part in form submit. */
  name?: string;
  required?: boolean;
  disabled?: boolean;
  /**
   * Required, not optional. A `<label>` wrapping this names nothing: the
   * trigger is a button, and a label only associates with a native control.
   * Sixty-three call sites passed one and the sixty-fourth did not — the
   * Result filter on the Test Run page, which a screen reader announced as an
   * unnamed combobox while every other filter beside it had a name. Making it
   * required is the only version of this that the next call site cannot get
   * wrong.
   */
  ariaLabel: string;
  /** Shown before the label, inside the trigger. Options stay plain text —
   *  an icon repeated down every row of the list is noise, not a signpost. */
  leadingIcon?: ReactNode;
  /**
   * Size the control to its widest option instead of taking a width from the
   * caller. For a control whose options are user-entered — a phase, a round —
   * any fixed width is guesswork: too wide leaves the empty gutter this was
   * added to remove, too narrow truncates a name someone chose.
   *
   * Widest, not current: sizing to the selected label would resize the control
   * on every choice and shove whatever sits beside it sideways.
   */
  autoWidth?: boolean;
  className?: string;
}) {
  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState(defaultValue ?? options[0]?.value ?? "");
  const selected = isControlled ? value : internalValue;

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [listBox, setListBox] = useState<{
    top: number;
    left: number;
    width: number;
    maxWidth: number;
    maxHeight: number;
    above: boolean;
  } | null>(null);
  const [portalTarget, setPortalTarget] = useState<Element | null>(null);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const nativeRef = useRef<HTMLSelectElement>(null);
  const listboxId = useId();

  /* Shared by the trigger and by the hidden copy `autoWidth` measures: the
   * two were written out separately, and if they ever differ the measured
   * width is the wrong one. */
  const BOX = "py-2 pr-2.5 pl-3 text-sm";

  const selectedIndex = Math.max(
    options.findIndex((option) => option.value === selected),
    0,
  );
  const selectedLabel = options[selectedIndex]?.label ?? "";

  const searchable = options.length >= SEARCHABLE_FROM;
  const [query, setQuery] = useState("");
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return options;
    }
    return options.filter((option) => option.label.toLowerCase().includes(needle));
  }, [options, query]);

  function commit(next: string) {
    if (!isControlled) {
      setInternalValue(next);
    }
    // The hidden select is uncontrolled, so assigning straight to `.value` is
    // safe (React isn't tracking it) — then a bubbling change event lets any
    // ancestor form react exactly as it would to a native select.
    const native = nativeRef.current;
    if (native && native.value !== next) {
      native.value = next;
      native.dispatchEvent(new Event("change", { bubbles: true }));
    }
    onChange?.(next);
    close();
  }

  function close() {
    setOpen(false);
    setQuery("");
    setListBox(null);
    setPortalTarget(null);
    triggerRef.current?.focus();
  }

  function openList() {
    setQuery("");
    setActiveIndex(selectedIndex);
    const trigger = triggerRef.current;
    if (trigger) {
      const rect = trigger.getBoundingClientRect();
      // Portals out to `<body>` (or the nearest open `<dialog>`) rather than
      // sitting `absolute` inside the trigger's own wrapper: a wrapper inside
      // a dialog clips its own overflow, so a list that opens near the bottom
      // of one got cut short and needed its own internal scroll to reach the
      // rest — the same fix `Tooltip` needed for the same reason.
      const target = trigger.closest("dialog") ?? document.body;
      // Where `fixed` coordinates are measured from. A dialog carries
      // `backdrop-filter`, which makes it the containing block for any fixed
      // descendant, so inside one the list's top/left are relative to the
      // dialog's own box rather than the viewport.
      const originRect =
        target === document.body ? { top: 0, left: 0 } : target.getBoundingClientRect();
      // How much room there actually is. The viewport, deliberately, not the
      // dialog: a dialog is sized to its contents, so a short one — a picker
      // whose list came back empty is about 200px tall — left no space either
      // side of the trigger, and a two-option list was squeezed into a
      // scrolling box 80px high. A containing block positions a fixed child;
      // it does not clip it, so the list may hang over the dialog's edge and
      // still be read in full.
      const roomRect = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };

      const GAP = 4;
      const rowHeightEstimate = 34;
      const searchRowHeight = searchable ? 45 : 0;
      const wantedHeight = Math.min(
        320,
        options.length * rowHeightEstimate + 8 + searchRowHeight,
      );
      const spaceBelow = roomRect.bottom - rect.bottom - GAP;
      const spaceAbove = rect.top - roomRect.top - GAP;
      const above = spaceBelow < wantedHeight && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(320, above ? spaceAbove : spaceBelow));

      setListBox({
        top: (above ? rect.top - GAP : rect.bottom + GAP) - originRect.top,
        left: rect.left - originRect.left,
        // The trigger's width is the floor, not the width. Pinning the list to
        // it exactly looked tidy on a wide field and broke every narrow one:
        // a filter select is about sixty pixels, so "Critical" came out as
        // "Critic / al" over two lines.
        width: rect.width,
        // ...and the ceiling is whichever comes first, the window's own edge
        // or a width past which a dropdown stops reading as a dropdown.
        // Without the first, a long option runs off-screen; without the
        // second, it turns the list into a banner across the page.
        maxWidth: Math.max(
          rect.width,
          Math.min(CONTENT_MAX_WIDTH, roomRect.right - rect.left - GAP),
        ),
        maxHeight,
        above,
      });
      setPortalTarget(target);
    }
    setOpen(true);
  }

  // A form reset (FilterForm's "Clear filters" calls form.reset()) restores the
  // hidden native select to its defaultValue, but nothing would tell our own
  // state — the trigger would keep showing the cleared filter's label. The
  // reset event fires *before* the browser restores values, so read it back on
  // the next frame rather than synchronously.
  useEffect(() => {
    const native = nativeRef.current;
    const form = native?.form;
    if (!form || isControlled) {
      return;
    }
    function onReset() {
      requestAnimationFrame(() => setInternalValue(native?.value ?? ""));
    }
    form.addEventListener("reset", onReset);
    return () => form.removeEventListener("reset", onReset);
  }, [isControlled]);

  useEffect(() => {
    if (!open) {
      return;
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      // The list is portalled out of the wrapper's own subtree, so a click
      // on one of its options no longer counts as "inside" by DOM structure
      // alone — checked separately here, or every option click would look
      // like an outside click and close the list before `commit` ran.
      if (!wrapperRef.current?.contains(target) && !popupRef.current?.contains(target)) {
        setOpen(false);
      }
    }
    // Fixed coordinates go stale as soon as an ancestor scrolls or the window
    // resizes — but the list scrolling inside itself moves nothing, and the
    // capture-phase listener sees that too. Without this guard, scrolling a
    // list long enough to need scrolling closed it on the first wheel tick.
    function onScrollOrResize(event: Event) {
      if (event.type === "scroll" && popupRef.current?.contains(event.target as Node)) {
        return;
      }
      setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    // Attached next frame, not in this same tick: inserting the portalled
    // list can itself fire a "scroll" event (a scrollable dialog ancestor's
    // own scroll-anchoring adjusting for the newly added content) — caught
    // immediately, that reads as a user scroll and closes the list the
    // instant it opens.
    const raf = requestAnimationFrame(() => {
      window.addEventListener("scroll", onScrollOrResize, true);
      window.addEventListener("resize", onScrollOrResize);
    });
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open]);

  // Move focus onto the list when it opens, so the arrow keys reach its own
  // key handler rather than staying on the trigger, and keep the active row in
  // view while arrowing through a long list.
  useEffect(() => {
    if (!open) {
      return;
    }
    const focusTarget = searchable ? searchRef.current : listRef.current;
    if (focusTarget && document.activeElement !== focusTarget) {
      focusTarget.focus();
    }
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, searchable]);

  function onTriggerKeyDown(event: ReactKeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openList();
    }
  }

  function onListKeyDown(event: ReactKeyboardEvent) {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => Math.min(index + 1, visible.length - 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => Math.max(index - 1, 0));
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(visible.length - 1);
        break;
      case " ":
        if (searchable) {
          return;
        }
      // falls through
      case "Enter":
        event.preventDefault();
        if (visible[activeIndex]) {
          commit(visible[activeIndex].value);
        }
        break;
      case "Escape":
        event.preventDefault();
        close();
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
        // Typeahead: jump to the first option starting with the typed letter.
        // Only where there is no filter box — with one, the letter belongs to
        // it, and it already matches anywhere in the label rather than just
        // the start, which is what a list of "REQ-PM-0xx" codes needs.
        if (!searchable && event.key.length === 1) {
          const match = options.findIndex((option) =>
            option.label.toLowerCase().startsWith(event.key.toLowerCase()),
          );
          if (match >= 0) {
            setActiveIndex(match);
          }
        }
    }
  }

  return (
    /* `w-fit` with autoWidth, or the measuring box below sets an intrinsic
       width that nothing uses: a block wrapper fills its container whatever
       its contents want, which in a table cell is the whole column. It worked
       in a flex row — where an item is already content-sized — and so looked
       right everywhere it had been used before. */
    <div ref={wrapperRef} className={`relative ${autoWidth ? "w-fit" : ""} ${className}`}>
      {name && (
        <select
          ref={nativeRef}
          name={name}
          required={required}
          disabled={disabled}
          defaultValue={selected}
          aria-hidden="true"
          tabIndex={-1}
          className="pointer-events-none absolute inset-0 h-full w-full opacity-0"
        >
          {/* A required select needs a matching empty option for an unset
              value to actually count as invalid. */}
          {!options.some((option) => option.value === "") && <option value="" />}
          {options.map((option, index) =>
            option.group && option.group !== options[index - 1]?.group ? (
              <optgroup key={`${option.value}-group`} label={option.group}>
                {options
                  .filter((other) => other.group === option.group)
                  .map((other) => (
                    <option key={other.value} value={other.value}>
                      {other.label}
                    </option>
                  ))}
              </optgroup>
            ) : option.group ? null : (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ),
          )}
        </select>
      )}

      {autoWidth && (
        /* Every option laid out with the trigger's own horizontal chrome, at
           zero height: it contributes width to this box and nothing else. A
           width class from the caller still wins — this only decides the
           intrinsic width. */
        <div aria-hidden="true" className="h-0 overflow-hidden">
          {options.map((option) => (
            <div
              key={option.value}
              /* Same horizontal chrome as the trigger, border included: two
                 pixels of it, left off, let the control still shift by two
                 when the chosen label was the widest one. */
              className={`flex items-center gap-2 rounded-md border border-transparent ${BOX}`}
            >
              {leadingIcon && <span className="shrink-0">{leadingIcon}</span>}
              <span className="whitespace-nowrap">{option.label}</span>
              <span className="size-3.5 shrink-0" />
            </div>
          ))}
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onTriggerKeyDown}
        className={`flex w-full items-center justify-between gap-2 rounded-md border border-border bg-surface ${BOX} text-left text-foreground shadow-sm transition-colors outline-none hover:bg-black/[.02] focus-visible:border-brand focus-visible:ring-1 focus-visible:ring-brand disabled:pointer-events-none disabled:opacity-50 dark:hover:bg-white/[.04]`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {leadingIcon && <span className="shrink-0 text-muted">{leadingIcon}</span>}
          <span className="truncate">{selectedLabel}</span>
        </span>
        <ChevronRightIcon className="size-3.5 shrink-0 rotate-90 text-muted" />
      </button>

      {open &&
        listBox &&
        portalTarget &&
        createPortal(
          <div
            ref={popupRef}
            /* The list is portalled to the body, but React still bubbles its
               events up the React tree — so a click on an option arrived at
               whatever the Select happens to sit inside. In a table row that
               expands when clicked, picking a result also opened the panel
               underneath it, every time, with nothing on screen to explain
               why. Stopped here rather than in each container, because every
               container has the same problem. */
            onClick={(event) => event.stopPropagation()}
            style={{
              top: listBox.top,
              left: listBox.left,
              // `max-content` between the two bounds: the list is as wide as
              // it needs to be, never narrower than the field it belongs to,
              // never wider than it has room for. As an inline style rather
              // than a `min-w-*` class, since a min-width beats a max-width in
              // the cascade and the clamp would lose.
              width: "max-content",
              minWidth: listBox.width,
              maxWidth: listBox.maxWidth,
              maxHeight: listBox.maxHeight,
            }}
            className={`fixed z-20 flex flex-col overflow-hidden rounded-md border border-border bg-surface shadow-lg ${
              listBox.above ? "-translate-y-full" : ""
            }`}
          >
            {searchable && (
              <div className="border-b border-border p-1.5">
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={onListKeyDown}
                  placeholder="Type to filter"
                  aria-label="Filter options"
                  aria-controls={listboxId}
                  aria-activedescendant={`${listboxId}-${activeIndex}`}
                  className="w-full rounded border border-border bg-surface px-2 py-1 text-sm text-foreground outline-none focus-visible:border-brand"
                />
              </div>
            )}
            <ul
              ref={listRef}
              id={listboxId}
              role="listbox"
              tabIndex={-1}
              aria-activedescendant={`${listboxId}-${activeIndex}`}
              onKeyDown={onListKeyDown}
              className="flex-1 overflow-auto py-1 outline-none"
            >
              {visible.length === 0 && (
                <li className="px-3 py-2 text-sm text-muted">No match</li>
              )}
              {visible.map((option, index) => {
                const isSelected = option.value === selected;
                const isActive = index === activeIndex;
                /* Drawn where the group changes, so a heading never repeats
                   and the filter box can hide a whole run without leaving
                   its heading behind over somebody else's options. */
                const heading =
                  option.group && option.group !== visible[index - 1]?.group ? option.group : null;
                return (
                  <Fragment key={`${option.value}-group`}>
                  {heading && (
                    /* `presentation`, not an option: it is a label, and a
                       listbox that counts it as one would let the arrow keys
                       land on something that cannot be chosen. */
                    <li
                      role="presentation"
                      className="px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wider text-muted uppercase"
                    >
                      {option.group}
                    </li>
                  )}
                  <li
                    key={option.value}
                    id={`${listboxId}-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    data-index={index}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => commit(option.value)}
                    className={`cursor-pointer px-3 py-1.5 text-sm break-words ${
                      isSelected ? "font-medium text-brand" : "text-foreground"
                    } ${isActive ? "bg-black/[.05] dark:bg-white/[.08]" : ""}`}
                  >
                    {option.label}
                  </li>
                  </Fragment>
                );
              })}
            </ul>
          </div>,
          portalTarget,
        )}
    </div>
  );
}
