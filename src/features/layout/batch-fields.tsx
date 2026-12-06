import { useEffect, useRef, useState } from 'react';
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
  commitOnBlur?: boolean;
  onChange(v: number): void;
  /** Called when the user clears the input to empty on an optional numeric field. */
  onClear?(): void;
}

/**
 * Controlled numeric input for single or multi-element DC Layout inspectors.
 * Keeps a local text draft while focused so Backspace-to-empty, replacement typing, and leading `"-"` on signed
 * fields (`-300`) are never clobbered mid-edit. With `commitOnBlur`, typed drafts wait until blur, Enter, Ctrl/Cmd+S,
 * or native change (with Escape reverting) so intermediate digits never trigger clamping side effects.
 */
export function BatchNumber({
  label,
  value,
  mixed,
  placeholder,
  min,
  max,
  commitOnBlur = false,
  onChange,
  onClear,
}: BatchNumberProps) {
  const showMixed = mixed ?? (value === undefined && !onClear);
  const externalText = value === undefined ? '' : String(value);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);
  const draftRef = useRef(externalText);

  if (value !== prevValue) {
    setPrevValue(value);
    if (!focused) {
      setDraft(undefined);
    }
  }

  const commitDraft = (rawDraft: string) => {
    dirtyRef.current = false;
    const s = rawDraft.trim();
    if (s === '') {
      if (onClear) {
        draftRef.current = '';
        setDraft(undefined);
        if (value !== undefined || showMixed) onClear();
      } else {
        draftRef.current = externalText;
        setDraft(undefined);
      }
      return;
    }
    if (!COMPLETE_NUMBER_RE.test(s)) {
      draftRef.current = externalText;
      setDraft(undefined);
      return;
    }
    const n = Number(s);
    if (!Number.isFinite(n) || (min !== undefined && n < min)) {
      draftRef.current = externalText;
      setDraft(undefined);
      return;
    }
    const committed = max !== undefined && n > max ? max : n;
    draftRef.current = String(committed);
    setDraft(undefined);
    if (committed !== value || showMixed) onChange(committed);
  };

  const commitDraftRef = useRef(commitDraft);
  useEffect(() => {
    commitDraftRef.current = commitDraft;
  });

  useEffect(() => {
    if (!commitOnBlur) return;
    const el = inputRef.current;
    if (!el) return;
    const onNativeChange = () => {
      if (!dirtyRef.current) return;
      commitDraftRef.current(draftRef.current);
    };
    el.addEventListener('change', onNativeChange);
    return () => el.removeEventListener('change', onNativeChange);
  }, [commitOnBlur]);

  const allowNegative = min === undefined || min < 0;

  return (
    <Field label={label}>
      <input
        ref={inputRef}
        type="text"
        inputMode={allowNegative ? 'text' : 'decimal'}
        value={draft ?? externalText}
        placeholder={showMixed ? 'mixed' : placeholder}
        onFocus={() => {
          setFocused(true);
          dirtyRef.current = false;
          draftRef.current = externalText;
        }}
        onChange={(e) => {
          const raw = e.target.value;
          if (commitOnBlur) {
            dirtyRef.current = true;
            draftRef.current = raw;
            setDraft(raw);
            return;
          }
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
          if (commitOnBlur) {
            if (dirtyRef.current) {
              commitDraft(draftRef.current);
            } else {
              draftRef.current = externalText;
              setDraft(undefined);
            }
            return;
          }
          if ((draft ?? externalText).trim() === '' && onClear) {
            setDraft('');
            return;
          }
          setDraft(undefined);
        }}
        onKeyDown={(e) => {
          if (!commitOnBlur) return;
          if (e.key === 'Enter') {
            if (dirtyRef.current) {
              commitDraft(draftRef.current);
            } else {
              draftRef.current = externalText;
              setDraft(undefined);
            }
          } else if (e.key === 'Escape') {
            if (dirtyRef.current || draft !== undefined) {
              e.preventDefault();
              dirtyRef.current = false;
              draftRef.current = externalText;
              setDraft(undefined);
            }
          } else if (
            dirtyRef.current &&
            (e.ctrlKey || e.metaKey) &&
            !e.altKey &&
            e.key.toLowerCase() === 's'
          ) {
            commitDraft(draftRef.current);
          }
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
