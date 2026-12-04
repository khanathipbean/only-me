"use client";

import { useEffect, useRef, useState } from "react";
import { inputClass } from "@/lib/ui";

/**
 * A day, always read as `dd/mm/yyyy`.
 *
 * A native `<input type="date">` renders its value in the *browser's* locale
 * and nothing on the page can change that: the `lang` attribute was proposed
 * for it and never adopted, and there is no attribute, CSS property or script
 * hook that overrides it. So a reader whose Chrome is set to American English
 * saw `12/01/2026` where everything else this app prints said `1 Dec 2026` —
 * two date formats disagreeing about which number is the month, which is the
 * kind of thing nobody notices until a deadline is read wrong.
 *
 * So the value is drawn over the field in this app's own order, and the
 * native control is kept underneath for everything it is good at: the
 * platform calendar, the arrow keys, the segment editing, and a form value
 * that is always `yyyy-mm-dd` whatever the reader sees.
 *
 * The overlay gives way on focus. Someone typing has to see the segments
 * they are typing into, caret and all, and those segments are in the
 * browser's order whatever we do — there is no reaching them either. Reading
 * is where the ambiguity did its damage, and reading is what this fixes.
 */

/** `2026-12-01` → `01/12/2026`. String work, not `Date`: the input's value is
 *  a calendar day with no zone, and parsing it into a `Date` would re-open
 *  the midnight-UTC question `toDateInputValue` exists to avoid. */
function dayFirst(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "";
}

export function DateField({
  name,
  defaultValue,
  required,
  ariaLabel,
  className = "",
}: {
  name: string;
  defaultValue?: string;
  required?: boolean;
  /** Needed only where no `<label>` wraps this. */
  ariaLabel?: string;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(defaultValue ?? "");
  const [focused, setFocused] = useState(false);

  /* Read back from the DOM after every render, for the same reason
     `DateTimeField` does it: "Clear filters" calls `form.reset()`, and the
     empty value only lands a beat later when the navigation re-renders the
     page — no event announces that at all. `setValue` with the value it
     already holds bails out without re-rendering, so this costs nothing and
     cannot loop. */
  useEffect(() => {
    setValue(inputRef.current?.value ?? "");
  });

  const shown = focused ? null : value ? dayFirst(value) : "dd/mm/yyyy";

  return (
    <span className={`relative block ${className}`}>
      {shown !== null && (
        /* For the eye only: the field itself still carries the real value,
           and a screen reader reads that. A second copy here would be
           announced as content the field does not hold. */
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm ${
            value ? "text-foreground" : "text-muted"
          }`}
        >
          {shown}
        </span>
      )}
      <input
        ref={inputRef}
        type="date"
        name={name}
        defaultValue={defaultValue}
        required={required}
        aria-label={ariaLabel}
        onInput={(event) => setValue(event.currentTarget.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        /* Transparent, not hidden: the browser's own calendar button sits at
           the right end of this box and has to stay clickable, and the field
           has to keep its size so the row does not move when focus arrives. */
        className={`${inputClass} ${shown !== null ? "text-transparent" : "text-foreground"}`}
      />
    </span>
  );
}
