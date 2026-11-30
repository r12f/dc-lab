import { useState } from 'react';
import { isGenericVariant, type ItemSpecs, type ItemVariant } from '../../domain/items/types';
import type { Library } from '../../domain/library/library';
import { Button } from '../../ui/button';
import { Field, Section, TextField } from '../../ui/fields';
import { WarningList } from '../../ui/stat-grid';
import { CustomPropertiesSection } from '../properties/custom-properties-section';
import type { ItemVariantCommands } from './use-item-variants';
import { configuredDeviceMaxW, deviceTypicalW, validateItemVariant, variantLabel } from '../../domain/items/variants';
import { isActiveCable } from '../../domain/optics/cable-types';

interface Props {
  lib: Library;
  variant: ItemVariant;
  itemTypeName: string;
  readOnly: boolean;
  commands: ItemVariantCommands;
  /** After the item is deleted (e.g. go back to the item type). */
  onDeleted?(): void;
}

/** Override field: empty = inherit the item type's value (shown as the placeholder). */
function OverrideField({ label, value, inherited, onChange }: { label: string; value?: number; inherited: number; onChange(v: number | undefined): void }) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => (value === undefined ? '' : String(value)));
  const [lastProp, setLastProp] = useState(value);
  if (value !== lastProp) {
    setLastProp(value);
    if (!focused) setDraft(value === undefined ? '' : String(value));
  }
  return (
    <Field label={label}>
      <input
        type="number"
        min={0}
        step="any"
        value={focused ? draft : (value ?? '')}
        placeholder={`${inherited} (item type)`}
        onFocus={() => {
          setFocused(true);
          setDraft(value === undefined ? '' : String(value));
        }}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          if (raw.trim() === '') {
            onChange(undefined);
            return;
          }
          const n = Number(raw);
          if (!Number.isFinite(n)) return;
          if (n < 0) {
            setDraft('0');
            onChange(0);
            return;
          }
          onChange(n);
        }}
        onBlur={() => {
          setFocused(false);
          const trimmed = draft.trim();
          if (trimmed === '') {
            setDraft('');
            if (value !== undefined) onChange(undefined);
            return;
          }
          const parsed = Number(trimmed);
          const next = Number.isFinite(parsed) ? Math.max(0, parsed) : value;
          setDraft(next === undefined ? '' : String(next));
          if (next !== value) onChange(next);
        }}
      />
    </Field>
  );
}

/** Power and weight of a device item; empty fields inherit the item type. */
function DeviceSpecs({ lib, v, set, disabled }: { lib: Library; v: ItemVariant; set(p: Partial<ItemVariant>): void; disabled: boolean }) {
  const d = lib.devices.get(v.itemId);
  if (!d) return null;
  const s = v.specs ?? {};
  const put = (k: keyof ItemSpecs, x: number | undefined) => {
    const next: ItemSpecs = { ...s, [k]: x };
    if (x === undefined) delete next[k];
    set({ specs: Object.keys(next).length ? next : undefined });
  };
  return (
    <Section title="Power & weight">
      <p className="muted">Empty = item type value. Set a value to override it for this product.</p>
      <fieldset disabled={disabled} className="plain">
        <div className="row3">
          <OverrideField label="Typical W" value={s.typicalW} inherited={deviceTypicalW(d)} onChange={(x) => put('typicalW', x)} />
          <OverrideField label="Max W" value={s.maxW} inherited={configuredDeviceMaxW(d)} onChange={(x) => put('maxW', x)} />
          <OverrideField label="Weight kg" value={s.weightKg} inherited={d.weightKg} onChange={(x) => put('weightKg', x)} />
        </div>
      </fieldset>
    </Section>
  );
}

/** Optic / cable item: its own power (module W, or W per active cable end); empty = the item type's. */
function PowerSpec({ lib, v, set, disabled }: { lib: Library; v: ItemVariant; set(p: Partial<ItemVariant>): void; disabled: boolean }) {
  const inherited = v.target === 'optic' ? lib.optics.get(v.itemId)?.powerW : lib.cableMedia.get(v.itemId)?.powerWPerEnd;
  return (
    <Section title="Power">
      <p className="muted">Empty = item type value. Used where a BOM picks this item.</p>
      <fieldset disabled={disabled} className="plain">
        <OverrideField label={v.target === 'optic' ? 'Power W' : 'Power per end W'} value={v.specs?.typicalW} inherited={inherited ?? 0}
          onChange={(x) => set({ specs: x === undefined ? undefined : { typicalW: x } })} />
      </fieldset>
    </Section>
  );
}

function isBuiltinOwner(lib: Library, v: ItemVariant): boolean {
  switch (v.target) {
    case 'device':
      return lib.devices.sourceOf(v.itemId) === 'builtin';
    case 'rack':
      return lib.racks.sourceOf(v.itemId) === 'builtin';
    case 'optic':
      return lib.optics.sourceOf(v.itemId) === 'builtin';
    case 'cable':
      return lib.cableMedia.sourceOf(v.itemId) === 'builtin';
  }
}

/** Item (vendor product) editor: vendor, model / vendor PN, power / weight, custom properties. */
export function ItemVariantEditor({ lib, variant: v, itemTypeName, readOnly, commands, onDeleted }: Props) {
  const locked = readOnly || isGenericVariant(v);
  const usesBuiltinProps = isGenericVariant(v) && lib.variants.isSynthesized(v.id) && isBuiltinOwner(lib, v);
  const set = (patch: Partial<ItemVariant>) => commands.save({ ...v, ...patch });
  const warnings = validateItemVariant(lib, v);
  return (
    <>
      <WarningList warnings={warnings} />
      <Section title="Item">
        <p className="muted">{`Item of ${itemTypeName} · picked per line in Rack Designer BOMs`}</p>
        {locked && <p className="muted">Generic item: vendor, model, and overrides are fixed to the item type. Add your own item with “+ Item”.</p>}
        <fieldset disabled={locked} className="plain">
          <div className="row2">
            <TextField label="Vendor" value={v.vendor} onChange={(vendor) => set({ vendor })} />
            <TextField label="Model / Vendor PN" value={v.model} onChange={(model) => set({ model })} />
          </div>
        </fieldset>
      </Section>
      {v.target === 'device' && <DeviceSpecs lib={lib} v={v} set={set} disabled={locked} />}
      {(v.target === 'optic' || (v.target === 'cable' && (() => { const c = lib.cableMedia.get(v.itemId); return !!c && isActiveCable(c.type); })())) && (
        <PowerSpec lib={lib} v={v} set={set} disabled={locked} />
      )}
      <CustomPropertiesSection target={v.target} item={v} builtin={usesBuiltinProps} onChange={(properties) => set({ properties })} />
      {commands.canDelete(v) && <Button variant="danger" onClick={() => {
        if (!confirm(`Delete item "${variantLabel(v) || v.id}"?`)) return;
        commands.del(v);
        onDeleted?.();
      }}>✕ Delete item</Button>}
    </>
  );
}
