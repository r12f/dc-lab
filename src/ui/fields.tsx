import { useState, type ReactNode } from 'react';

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
}

function clampNumberBounds(n: number, min?: number, max?: number): number {
  let out = n;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

/** A number input without its own label (e.g. a cell of a compact grid with column headings); `ariaLabel` names it. */
export function NumberInput({ value, onChange, min, max, step, disabled, ariaLabel }: Omit<NumberFieldProps, 'label'> & { ariaLabel?: string }) {
  const safeValue = Number.isFinite(value) ? value : 0;
  const [draft, setDraft] = useState(() => String(safeValue));
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(safeValue);

  if (safeValue !== prevValue) {
    setPrevValue(safeValue);
    if (!focused) {
      setDraft(String(safeValue));
    }
  }

  const commitDraft = (rawDraft: string) => {
    const s = rawDraft.trim();
    if (s === '') {
      if (min === undefined || min <= 0) {
        setDraft('0');
        if (safeValue !== 0) onChange(0);
      } else {
        const clamped = clampNumberBounds(safeValue, min, max);
        setDraft(String(clamped));
        if (clamped !== safeValue) onChange(clamped);
      }
      return;
    }
    const n = Number(s);
    if (!Number.isFinite(n)) {
      setDraft(String(safeValue));
      return;
    }
    const clamped = clampNumberBounds(n, min, max);
    setDraft(String(clamped));
    if (clamped !== safeValue) onChange(clamped);
  };

  return (
    <input
      type="number"
      aria-label={ariaLabel}
      value={focused ? draft : String(safeValue)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onFocus={() => {
        setFocused(true);
        setDraft(String(safeValue));
      }}
      onChange={(e) => {
        const raw = e.target.value;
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
        commitDraft(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitDraft(e.currentTarget.value);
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
