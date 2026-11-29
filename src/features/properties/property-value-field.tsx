import type { PropertyDef, PropertyValue } from '../../domain/properties/types';
import { coerce, isValidPropertyValue } from '../../domain/properties/properties';
import { Field } from '../../ui/fields';
import { DecimalInput } from './decimal-input';

interface Props {
  def: PropertyDef;
  value: PropertyValue | undefined;
  onChange(value: PropertyValue | undefined): void;
}

/** Input for one custom property value, by property type. Empty = use the default. */
export function PropertyValueField({ def, value, onChange }: Props) {
  const validValue = isValidPropertyValue(def, value) ? value : undefined;
  const label = `${def.name}${def.type === 'number' && def.unit ? ` (${def.unit})` : ''}${def.showInBom ? ' · BOM' : ''}`;
  const defaultDisplay = !isValidPropertyValue(def, def.defaultValue)
    ? ''
    : def.type === 'boolean'
      ? def.defaultValue ? 'Yes' : 'No'
      : String(def.defaultValue);
  const placeholder = defaultDisplay ? `default: ${defaultDisplay}` : '';

  if (def.type === 'boolean') {
    return (
      <Field label={label}>
        <select value={validValue === undefined ? '' : String(validValue)} onChange={(e) => onChange(coerce(def, e.target.value))}>
          <option value="">{placeholder || '—'}</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      </Field>
    );
  }
  if (def.type === 'select') {
    return (
      <Field label={label}>
        <select value={validValue === undefined ? '' : String(validValue)} onChange={(e) => onChange(coerce(def, e.target.value))}>
          <option value="">{placeholder || '—'}</option>
          {(def.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      </Field>
    );
  }
  if (def.type === 'number') {
    return (
      <Field label={label}>
        <DecimalInput
          value={typeof validValue === 'number' ? validValue : undefined}
          placeholder={placeholder}
          onChange={onChange}
        />
      </Field>
    );
  }
  return (
    <Field label={label}>
      <input
        type="text"
        value={validValue === undefined ? '' : String(validValue)}
        placeholder={placeholder}
        onChange={(e) => onChange(coerce(def, e.target.value))}
      />
    </Field>
  );
}
