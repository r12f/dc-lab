import { useState } from 'react';
import { Field } from '../../ui/fields';

const COMPLETE_NUMBER_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

/** Value shared by all items, or undefined when they differ ("mixed"). */
export function common<T, K extends keyof T>(items: readonly T[], key: K): T[K] | undefined {
  const v = items[0]?.[key];
  return items.every((i) => i[key] === v) ? v : undefined;
}

/** True when two or more items disagree on `key` (distinguishes "mixed" from a shared `undefined`). */
export function isMixed<T, K extends keyof T>(items: readonly T[], key: K): boolean {
  return items.length > 1 && !items.every((i) => i[key] === items[0]?.[key]);
}

export interface BatchNumberProps {
  label: string;
  value: number | undefined;
  /** Whether the selection has conflicting values across multiple items. Defaults to `value === undefined && !onClear`. */
  mixed?: boolean;
  placeholder?: string;
  min?: number;
  max?: number;
  onChange(v: number): void;
  /** Called when the user clears the input to empty on an optional numeric field. */
  onClear?(): void;
}

/**
 * Controlled numeric input for single or multi-element DC Layout inspectors.
 * Keeps a local text draft while focused so Backspace-to-empty, replacement typing, and leading `"-"` on signed
 * fields (`-300`) are never clobbered mid-edit.
 */
export function BatchNumber({ label, value, mixed, placeholder, min, max, onChange, onClear }: BatchNumberProps) {
  const showMixed = mixed ?? (value === undefined && !onClear);
  const [draft, setDraft] = useState(() => (value === undefined ? '' : String(value)));
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setPrevValue(value);
    if (!focused) {
      setDraft(value === undefined ? '' : String(value));
    }
  }

  const allowNegative = min === undefined || min < 0;

  return (
    <Field label={label}>
      <input
        type="text"
        inputMode={allowNegative ? 'text' : 'decimal'}
        value={draft}
        placeholder={showMixed ? 'mixed' : placeholder}
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          const raw = e.target.value;
          const s = raw.trim();
          if (s === '') {
            setDraft(raw);
            onClear?.();
            return;
          }
          if (!COMPLETE_NUMBER_RE.test(s)) {
            setDraft(raw);
            return;
          }
          const n = Number(s);
          if (!Number.isFinite(n)) {
            setDraft(raw);
            return;
          }
          if (min !== undefined && n < min) {
            setDraft(raw);
            return;
          }
          if (max !== undefined && n > max) {
            setDraft(String(max));
            onChange(max);
            return;
          }
          setDraft(raw);
          onChange(n);
        }}
        onBlur={() => {
          setFocused(false);
          if (draft.trim() === '' && onClear) {
            setDraft('');
            return;
          }
          setDraft(value === undefined ? '' : String(value));
        }}
      />
    </Field>
  );
}

const MIXED_SELECT_VALUE = '__batch_select_mixed__';

/** Select over several items; shows "mixed" when they differ. */
export function BatchSelect<T extends string>({
  label,
  value,
  mixed,
  options,
  onChange,
}: {
  label: string;
  value: T | undefined;
  /** Whether the selection has conflicting values across multiple items. Defaults to `value === undefined`. */
  mixed?: boolean;
  options: { value: T; label: string }[];
  onChange(v: T): void;
}) {
  const showMixed = mixed ?? value === undefined;
  const selectValue = showMixed ? MIXED_SELECT_VALUE : (value ?? '');
  return (
    <Field label={label}>
      <select
        value={selectValue}
        onChange={(e) => {
          if (e.target.value !== MIXED_SELECT_VALUE) {
            onChange(e.target.value as T);
          }
        }}
      >
        {showMixed && <option value={MIXED_SELECT_VALUE}>mixed</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function BatchText({ label, value, onChange }: { label: string; value: string | undefined; onChange(v: string): void }) {
  return (
    <Field label={label}>
      <input value={value ?? ''} placeholder="mixed" onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

/**
 * Controlled single-entity text field with live uniqueness / non-empty validation:
 * holds a local raw draft while focused so Backspace-to-empty and trailing spaces while typing never clobber the caret,
 * commits trimmed valid values immediately, surfaces an inline `.error` message while invalid, and reverts to the last
 * valid `value` on blur.
 */
export function ValidatedTextField({
  label,
  value,
  validate,
  onChange,
}: {
  label: string;
  value: string;
  validate(candidate: string): string | undefined;
  onChange(next: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setPrevValue(value);
    if (!focused) {
      setDraft(value);
    }
  }

  const activeText = focused ? draft : value;
  const problem = validate(activeText);

  return (
    <div>
      <Field label={label}>
        <input
          value={activeText}
          aria-invalid={problem ? true : undefined}
          onFocus={() => {
            setFocused(true);
            setDraft(value);
          }}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            if (!validate(raw)) {
              onChange(raw.trim());
            }
          }}
          onBlur={() => {
            setFocused(false);
            setDraft(value);
          }}
        />
      </Field>
      {problem && <p className="error">{problem}</p>}
    </div>
  );
}
