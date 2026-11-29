import { useState } from 'react';
import { PROPERTY_TARGETS, type PropertyDef, type PropertyTarget, type PropertyType } from '../../domain/properties/types';
import { coerce, normalizePropertyDef, parseChoices } from '../../domain/properties/properties';
import { Button } from '../../ui/button';
import { Field, SelectField, TextField } from '../../ui/fields';
import { DecimalInput } from './decimal-input';

interface Props {
  def: PropertyDef;
  onChange(def: PropertyDef): void;
  onRemove(): void;
}

const typeOptions: { value: PropertyType; label: string }[] = [
  { value: 'text', label: 'Text' }, { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Yes / No' }, { value: 'select', label: 'Choice list' },
];

const booleanDefaultOptions = [
  { value: '', label: '—' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

function toggle(list: PropertyTarget[], t: PropertyTarget, on: boolean): PropertyTarget[] {
  return on ? [...new Set([...list, t])] : list.filter((x) => x !== t);
}

/** Editor for one project-wide property definition. */
export function PropertyDefEditor({ def, onChange, onRemove }: Props) {
  const [choicesDraft, setChoicesDraft] = useState(() => (def.options ?? []).join(', '));
  const optionsKey = (def.options ?? []).join('\u0000');
  const [prevOptionsKey, setPrevOptionsKey] = useState(optionsKey);
  if (optionsKey !== prevOptionsKey) {
    setPrevOptionsKey(optionsKey);
    if (parseChoices(choicesDraft).join('\u0000') !== optionsKey) {
      setChoicesDraft((def.options ?? []).join(', '));
    }
  }

  const set = (patch: Partial<PropertyDef>) => onChange(normalizePropertyDef({ ...def, ...patch }));
  const options = def.options ?? [];

  return (
    <div className="subcard">
      <div className="row2">
        <TextField label="Name" value={def.name} onChange={(name) => set({ name })} />
        <SelectField<PropertyType>
          label="Type"
          value={def.type}
          options={typeOptions}
          onChange={(type) => set({ type, defaultValue: undefined })}
        />
      </div>
      {def.type === 'select' && (
        <Field label="Choices (comma separated)">
          <input
            value={choicesDraft}
            onChange={(e) => {
              const raw = e.target.value;
              setChoicesDraft(raw);
              set({ options: parseChoices(raw) });
            }}
            onBlur={() => setChoicesDraft((def.options ?? []).join(', '))}
          />
        </Field>
      )}
      <div className="row2">
        {def.type === 'number' && <TextField label="Unit" value={def.unit ?? ''} onChange={(unit) => set({ unit: unit || undefined })} />}
        {def.type === 'boolean' ? (
          <SelectField
            label="Default"
            value={typeof def.defaultValue === 'boolean' ? String(def.defaultValue) : ''}
            options={booleanDefaultOptions}
            onChange={(v) => set({ defaultValue: coerce(def, v) })}
          />
        ) : def.type === 'select' ? (
          <SelectField
            label="Default"
            value={typeof def.defaultValue === 'string' && options.includes(def.defaultValue) ? def.defaultValue : ''}
            options={[{ value: '', label: '—' }, ...options.map((o) => ({ value: o, label: o }))]}
            onChange={(v) => set({ defaultValue: coerce(def, v) })}
          />
        ) : def.type === 'number' ? (
          <Field label="Default">
            <DecimalInput
              value={typeof def.defaultValue === 'number' ? def.defaultValue : undefined}
              onChange={(defaultValue) => set({ defaultValue })}
            />
          </Field>
        ) : (
          <TextField
            label="Default"
            value={def.defaultValue === undefined ? '' : String(def.defaultValue)}
            onChange={(v) => set({ defaultValue: coerce(def, v) })}
          />
        )}
      </div>
      <div className="checks">
        {PROPERTY_TARGETS.map((t) => (
          <label key={t.id}>
            <input
              type="checkbox"
              checked={def.appliesTo.includes(t.id)}
              onChange={(e) => set({ appliesTo: toggle(def.appliesTo, t.id, e.target.checked) })}
            />
            {t.label}
          </label>
        ))}
        <label>
          <input type="checkbox" checked={def.showInBom} onChange={(e) => set({ showInBom: e.target.checked })} />
          Show in BOM
        </label>
      </div>
      <Button variant="danger" onClick={() => confirm(`Delete property "${def.name}" from every item?`) && onRemove()}>
        Delete property
      </Button>
    </div>
  );
}
