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
  commitOnBlur?: boolean;
}

function DeferredTextInput({
  value,
  disabled,
  onCommit,
}: {
  value: string;
  disabled?: boolean;
  onCommit(raw: string): void;
}) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(value);
  const dirtyRef = useRef(false);
  const draftRef = useRef(value);

  if (value !== prevValue) {
    setPrevValue(value);
    if (!focused) {
      setDraft(undefined);
    }
  }

  const commit = (raw: string) => {
    dirtyRef.current = false;
    draftRef.current = value;
    setDraft(undefined);
    onCommit(raw);
  };

  return (
    <input
      value={draft ?? value}
      disabled={disabled}
      onFocus={() => {
        setFocused(true);
        dirtyRef.current = false;
        draftRef.current = value;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        dirtyRef.current = true;
        draftRef.current = raw;
        setDraft(raw);
      }}
      onBlur={() => {
        setFocused(false);
        if (dirtyRef.current) {
          commit(draftRef.current);
        } else {
          setDraft(undefined);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (dirtyRef.current) {
            commit(draftRef.current);
          } else {
            setDraft(undefined);
          }
        } else if (e.key === 'Escape') {
          if (dirtyRef.current || draft !== undefined) {
            e.preventDefault();
            dirtyRef.current = false;
            draftRef.current = value;
            setDraft(undefined);
          }
        } else if (
          dirtyRef.current &&
          (e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          e.key.toLowerCase() === 's'
        ) {
          commit(draftRef.current);
        }
      }}
    />
  );
}

export function TextField({ label, value, onChange, disabled, commitOnBlur = false }: TextFieldProps) {
  return (
    <Field label={label}>
      {commitOnBlur ? (
        <DeferredTextInput
          value={value}
          disabled={disabled}
          onCommit={(raw) => {
            if (raw !== value) onChange(raw);
          }}
        />
      ) : (
        <input value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      )}
    </Field>
  );
}

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

interface CommaListFieldProps<T extends string | number> {
  label: string;
  items: readonly T[];
  parse(raw: string): T[];
  onChange(items: T[]): void;
  disabled?: boolean;
  commitOnBlur?: boolean;
}

export function CommaListField<T extends string | number>({
  label,
  items,
  parse,
  onChange,
  disabled,
  commitOnBlur = false,
}: CommaListFieldProps<T>) {
  const [draft, setDraft] = useState<{ raw: string; parsed: readonly T[] }>();
  if (commitOnBlur) {
    return (
      <Field label={label}>
        <DeferredTextInput
          value={items.join(', ')}
          disabled={disabled}
          onCommit={(raw) => {
            const parsed = parse(raw);
            if (!sameList(parsed, items)) onChange(parsed);
          }}
        />
      </Field>
    );
  }
  const value = draft && sameList(draft.parsed, items) ? draft.raw : items.join(', ');
  return (
    <Field label={label}>
      <input
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const raw = e.target.value;
          const parsed = parse(raw);
          setDraft({ raw, parsed });
          if (!sameList(parsed, items)) onChange(parsed);
        }}
        onBlur={() => setDraft(undefined)}
      />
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
  const externalText = String(safeValue);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const [prevValue, setPrevValue] = useState(safeValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);
  const draftRef = useRef(externalText);

  if (safeValue !== prevValue) {
    setPrevValue(safeValue);
    if (!focused) {
      setDraft(undefined);
    }
  }

  const commitDraft = (rawDraft: string, badInput?: boolean) => {
    dirtyRef.current = false;
    if (badInput) {
      draftRef.current = externalText;
      setDraft(undefined);
      return;
    }
    const s = rawDraft.trim();
    if (s === '') {
      if (min === undefined || min <= 0) {
        draftRef.current = '0';
        setDraft(undefined);
        if (safeValue !== 0) onChange(0);
      } else {
        const clamped = clampNumberBounds(safeValue, min, max);
        draftRef.current = String(clamped);
        setDraft(undefined);
        if (clamped !== safeValue) onChange(clamped);
      }
      return;
    }
    const n = Number(s);
    if (!Number.isFinite(n) || (commitOnBlur && min !== undefined && n < min)) {
      draftRef.current = externalText;
      setDraft(undefined);
      return;
    }
    const clamped = clampNumberBounds(n, min, max);
    draftRef.current = String(clamped);
    setDraft(undefined);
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
      value={draft ?? externalText}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onFocus={() => {
        setFocused(true);
        draftRef.current = externalText;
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
            draftRef.current = externalText;
            setDraft(undefined);
          }
          return;
        }
        commitDraft(e.currentTarget.value, e.currentTarget.validity?.badInput);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (commitOnBlur) {
            if (dirtyRef.current) {
              commitDraft(draftRef.current, e.currentTarget.validity?.badInput);
            } else {
              draftRef.current = externalText;
              setDraft(undefined);
            }
          } else {
            commitDraft(e.currentTarget.value, e.currentTarget.validity?.badInput);
          }
        } else if (commitOnBlur && e.key === 'Escape') {
          if (dirtyRef.current || draft !== undefined) {
            e.preventDefault();
            dirtyRef.current = false;
            draftRef.current = externalText;
            setDraft(undefined);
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
