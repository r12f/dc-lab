import type { DeviceCategory, DeviceDefinition } from '../../domain/device/types';
import {
  canBeRepeatable,
  canHaveZeroHeight,
  categoryPickerLabel,
  DEVICE_CATEGORIES,
  isCoolingCategory,
  isRepeatable,
  normalizeDeviceForCategory,
  traitsOf,
} from '../../domain/device/categories';
import type { UnitSystem } from '../../domain/units';
import { NumberField, Section, SelectField, TextField } from '../../ui/fields';
import { InfoTip } from '../../ui/info-tip';

export const REPEATABLE_TOOLTIP_TEXT =
  'One placement can stack n copies (drawn as one block, counted n times in the BOM). Not for devices cabled individually (switches).';

interface Props {
  device: DeviceDefinition;
  onChange(device: DeviceDefinition): void;
}

const categoryOptions = DEVICE_CATEGORIES.map((c) => ({ value: c, label: categoryPickerLabel(c) }));
const systemOptions = [{ value: 'RU' as UnitSystem, label: 'RU' }, { value: 'OU' as UnitSystem, label: 'OU' }];

export function DeviceGeneralForm({ device: d, onChange }: Props) {
  const set = (patch: Partial<DeviceDefinition>) => onChange({ ...d, ...patch });
  const minHeight = canHaveZeroHeight(d.category) ? 0 : 1;
  return (
    <Section title="General">
      <TextField label="Id" value={d.id} onChange={() => undefined} disabled />
      <TextField label="Name" value={d.name} onChange={(name) => set({ name })} />
      <SelectField<DeviceCategory> label="Category" value={d.category} options={categoryOptions}
        onChange={(category) => onChange(normalizeDeviceForCategory({ ...d, category }))} />
      <div className="row2">
        <NumberField label="Height" value={d.height.units} min={minHeight} commitOnBlur
          onChange={(units) => onChange(normalizeDeviceForCategory({ ...d, height: { ...d.height, units: Math.max(minHeight, units) } }))} />
        <SelectField<UnitSystem> label="Unit" value={d.height.system} options={systemOptions}
          onChange={(system) => set({ height: { ...d.height, system } })} />
      </div>
      {canBeRepeatable(d) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <label className="checkbox" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <input type="checkbox" checked={isRepeatable(d)} onChange={(e) => set({ repeatable: e.target.checked })} />
            <span>Repeatable</span>
          </label>
          <InfoTip label="About Repeatable" text={REPEATABLE_TOOLTIP_TEXT} />
        </div>
      )}
      <div className="row2">
        <NumberField label="Depth (mm)" value={d.depthMm} min={0} onChange={(depthMm) => set({ depthMm })} />
        <NumberField label="Weight (kg)" value={d.weightKg} min={0} step={0.1} onChange={(weightKg) => set({ weightKg })} />
      </div>
      <div className="row2">
        <NumberField label="Typical W" value={d.power.typicalW} min={0}
          onChange={(typicalW) => set({ power: { ...d.power, typicalW } })} />
        <NumberField label="Max W" value={d.power.maxW} min={0}
          onChange={(maxW) => set({ power: { ...d.power, maxW } })} />
      </div>
      {isCoolingCategory(d.category) && (
        <div className="row2">
          <NumberField label="Cooling capacity kW" value={d.cooling?.capacityKw ?? 0} min={0}
            onChange={(capacityKw) => set({ cooling: { pumpW: d.cooling?.pumpW ?? 0, capacityKw } })} />
          <NumberField label="Pump power W" value={d.cooling?.pumpW ?? 0} min={0}
            onChange={(pumpW) => set({ cooling: { capacityKw: d.cooling?.capacityKw ?? 0, pumpW } })} />
        </div>
      )}
      {traitsOf(d.category).suppliesPower && (
        <NumberField label="Supply capacity W" value={d.power.capacityW ?? 0} min={0}
          onChange={(capacityW) => set({ power: { ...d.power, capacityW } })} />
      )}
    </Section>
  );
}
