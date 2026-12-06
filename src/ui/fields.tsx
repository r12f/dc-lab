import { useEffect, useRef, useState, type ReactNode } from 'react';

interface FieldProps {
  label: string;
  children: ReactNode;
}

export function Field({ label, children }: FieldProps) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}

export function TextField({ label, value, onChange, disabled }: TextFieldProps) {
  return (
    <Field label={label}>
      <input value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

interface NumberFieldProps {
  label: string;
  value: number;
  onChange(value: number): void;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  commitOnBlur?: boolean;
}

function clampNumberBounds(n: number, min?: number, max?: number): number {
  let out = n;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

/** A number input without its own label (e.g. a cell of a compact grid with column headings); `ariaLabel` names it. */
export function NumberInput({
  value,
  onChange,
  min,
  max,
  step,
  disabled,
  ariaLabel,
  commitOnBlur = false,
}: Omit<NumberFieldProps, 'label'> & { ariaLabel?: string }) {
  const safeValue = Number.isFinite(value) ? value : 0;
  const [draft, setDraft] = useState(() => String(safeValue));
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(safeValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);
  const draftRef = useRef(String(safeValue));

  if (safeValue !== prevValue) {
    setPrevValue(safeValue);
    if (!focused) {
      setDraft(String(safeValue));
    }
  }

  const commitDraft = (rawDraft: string, badInput?: boolean) => {
    dirtyRef.current = false;
    if (badInput) {
      draftRef.current = String(safeValue);
      setDraft(String(safeValue));
      return;
    }
    const s = rawDraft.trim();
    if (s === '') {
      if (min === undefined || min <= 0) {
        draftRef.current = '0';
        setDraft('0');
        if (safeValue !== 0) onChange(0);
      } else {
        const clamped = clampNumberBounds(safeValue, min, max);
        draftRef.current = String(clamped);
        setDraft(String(clamped));
        if (clamped !== safeValue) onChange(clamped);
      }
      return;
    }
    const n = Number(s);
    if (!Number.isFinite(n)) {
      draftRef.current = String(safeValue);
      setDraft(String(safeValue));
      return;
    }
    const clamped = clampNumberBounds(n, min, max);
    draftRef.current = String(clamped);
    setDraft(String(clamped));
    if (clamped !== safeValue) onChange(clamped);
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
      commitDraftRef.current(draftRef.current, el.validity?.badInput);
    };
    el.addEventListener('change', onNativeChange);
    return () => el.removeEventListener('change', onNativeChange);
  }, [commitOnBlur]);

  return (
    <input
      ref={inputRef}
      type="number"
      aria-label={ariaLabel}
      value={focused ? draft : String(safeValue)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onFocus={() => {
        setFocused(true);
        draftRef.current = String(safeValue);
        setDraft(String(safeValue));
        dirtyRef.current = false;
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
          if (min === undefined || min <= 0) onChange(0);
          return;
        }
        const n = Number(s);
        if (!Number.isFinite(n)) {
          setDraft(raw);
          return;
        }
        if (min !== undefined && min >= 0 && n < 0) {
          setDraft(String(min));
          onChange(min);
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
      onBlur={(e) => {
        setFocused(false);
        if (commitOnBlur) {
          if (dirtyRef.current) {
            commitDraft(draftRef.current, e.currentTarget.validity?.badInput);
          } else {
            draftRef.current = String(safeValue);
            setDraft(String(safeValue));
          }
          return;
        }
        commitDraft(e.currentTarget.value, e.currentTarget.validity?.badInput);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitDraft(commitOnBlur ? draftRef.current : e.currentTarget.value, e.currentTarget.validity?.badInput);
        } else if (commitOnBlur && e.key === 'Escape') {
          if (dirtyRef.current || draft !== String(safeValue)) {
            e.preventDefault();
            dirtyRef.current = false;
            draftRef.current = String(safeValue);
            setDraft(String(safeValue));
          }
        } else if (
          commitOnBlur &&
          dirtyRef.current &&
          (e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          e.key.toLowerCase() === 's'
        ) {
          commitDraft(draftRef.current, e.currentTarget.validity?.badInput);
        }
      }}
    />
  );
}

export function NumberField({ label, ...rest }: NumberFieldProps) {
  return (
    <Field label={label}>
      <NumberInput {...rest} />
    </Field>
  );
}

export interface Option<T extends string> {
  value: T;
  label: string;
}

interface SelectFieldProps<T extends string> {
  label: string;
  value: T;
  options: Option<T>[];
  onChange(value: T): void;
  disabled?: boolean;
}

export function SelectField<T extends string>({ label, value, options, onChange, disabled }: SelectFieldProps<T>) {
  return (
    <Field label={label}>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="section">
      <header className="section-head">
        <h3>{title}</h3>
        {actions}
      </header>
      {children}
    </section>
  );
}
