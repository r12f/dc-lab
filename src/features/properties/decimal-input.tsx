import { useState } from 'react';

const COMPLETE_NUMBER_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

interface Props {
  value: number | undefined;
  placeholder?: string;
  onChange(value: number | undefined): void;
}

/**
 * Controlled decimal/signed number input that preserves intermediate keystrokes (`"-"`, `"1."`, `"1.0"`, `"-0."`)
 * while typing, committing valid numbers on each complete keystroke and tidying incomplete drafts on blur.
 */
export function DecimalInput({ value, placeholder, onChange }: Props) {
  const [draft, setDraft] = useState(() => (value === undefined ? '' : String(value)));
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    const trimmed = draft.trim();
    const draftNum = trimmed === '' ? undefined : COMPLETE_NUMBER_RE.test(trimmed) ? Number(trimmed) : NaN;
    if (draftNum !== value) {
      setDraft(value === undefined ? '' : String(value));
    }
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      placeholder={placeholder}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const s = raw.trim();
        if (s === '') {
          onChange(undefined);
        } else if (COMPLETE_NUMBER_RE.test(s)) {
          const n = Number(s);
          if (Number.isFinite(n)) onChange(n);
        }
      }}
      onBlur={() => setDraft(value === undefined ? '' : String(value))}
    />
  );
}
