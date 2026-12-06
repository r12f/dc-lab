import { isMultiFiber } from '../../domain/optics/connectors';
import type { OpticDefinition, OpticPackaging, Pigtail } from '../../domain/optics/types';
import { OPTIC_SCHEMA } from '../../domain/optics/types';
import {
  connectorMismatch,
  pigtailFiberMismatch,
  withOpticFormFactor,
  withOpticReach,
  withPackaging,
  withPigtail,
} from '../../domain/optics/factory';
import { FORM_FACTORS, HEAT_SINKS, heatSinkOf, type HeatSink } from '../../domain/ports/form-factors';
import { NumberField, Section, SelectField, TextField } from '../../ui/fields';
import { ItemSource } from '../../ui/item-source';
import { ReadOnlyNotice } from '../../ui/read-only-notice';
import { ExportJsonButton } from './export-json-button';
import { directAttachType } from '../../domain/ports/optic-match';

interface Props {
  optic: OpticDefinition;
  readOnly: boolean;
  onChange(o: OpticDefinition): void;
  onDuplicate(): void;
}

const packagingOptions: { value: OpticPackaging; label: string }[] = [
  { value: 'module', label: 'Pluggable module' },
  { value: 'pigtail', label: 'Pigtail (fiber attached)' },
];
const fiberOptions: { value: Pigtail['fiberType']; label: string }[] = [
  { value: 'fiber-sm', label: 'Single-mode' },
  { value: 'fiber-mm', label: 'Multimode' },
];
const formFactorOptions = (current: string) =>
  [...new Set([current, ...FORM_FACTORS.filter((f) => f.kind !== 'power' && f.kind !== 'copper').map((f) => f.id)])]
    .map((id) => ({ value: id, label: id }));

function PigtailSection({
  p,
  fiberError,
  onChange,
}: {
  p: Pigtail;
  fiberError?: string;
  onChange(p: Pigtail): void;
}) {
  const set = (patch: Partial<Pigtail>) => {
    const next: Pigtail = { ...p, ...patch };
    if (patch.connector !== undefined) {
      if (!isMultiFiber(next.connector)) {
        const rest = { ...next };
        delete rest.gender;
        onChange(rest);
        return;
      }
      if (!isMultiFiber(p.connector) && next.gender === undefined) {
        next.gender = 'female';
      }
    }
    onChange(next);
  };
  return (
    <Section title="Pigtail">
      <div className="row2">
        <NumberField label="Fiber legs" value={p.count} min={1} commitOnBlur onChange={(count) => set({ count: Math.max(1, count) })} />
        <NumberField label="Leg length m" value={p.lengthM} min={0} step={0.1} onChange={(lengthM) => set({ lengthM })} />
      </div>
      <div className="row2">
        <TextField label="End connector" value={p.connector} onChange={(connector) => set({ connector })} />
        <SelectField<Pigtail['fiberType']> label="Fiber" value={p.fiberType} options={fiberOptions} onChange={(fiberType) => set({ fiberType })} />
      </div>
      {fiberError && <p className="error">{fiberError}</p>}
      {isMultiFiber(p.connector) && (
        <SelectField<'' | 'male' | 'female'>
          label="End connector gender"
          value={p.gender ?? ''}
          options={[
            { value: '', label: '—' },
            { value: 'male', label: 'Male (pinned)' },
            { value: 'female', label: 'Female (unpinned)' },
          ]}
          onChange={(g) => set({ gender: g || undefined })}
        />
      )}
      <p className="muted">Patch cables must match the end connector; one cable per leg.</p>
    </Section>
  );
}

export function OpticInspector({ optic: o, readOnly, onChange, onDuplicate }: Props) {
  const set = (patch: Partial<OpticDefinition>) => onChange({ ...o, ...patch });
  const pigtail = o.packaging === 'pigtail';
  const connErr = connectorMismatch(o);
  const fiberErr = pigtailFiberMismatch(o);
  return (
    <>
      <ItemSource section="optics" itemId={o.id} builtin={readOnly} />
      {readOnly && <ReadOnlyNotice onDuplicate={onDuplicate} />}
      <fieldset disabled={readOnly} className="plain">
        <Section title="General">
          <TextField label="Id" value={o.id} onChange={() => undefined} disabled />
          <TextField label="Name" value={o.name} onChange={(name) => set({ name })} />
          <SelectField<OpticPackaging>
            label="Packaging"
            value={o.packaging}
            options={packagingOptions}
            onChange={(p) => onChange(withPackaging(o, p))}
          />
        </Section>
        <Section title="Interface">
          <div className="row2">
            <SelectField label="Form factor" value={o.formFactor} options={formFactorOptions(o.formFactor)} onChange={(formFactor) => onChange(withOpticFormFactor(o, formFactor))} />
            <NumberField label="Speed Gbps" value={o.speedGbps} min={0} onChange={(speedGbps) => set({ speedGbps })} />
          </div>
          <SelectField<HeatSink>
            label="Heat sink (must match the cage)"
            value={heatSinkOf(o)}
            options={HEAT_SINKS.map((h) => ({ value: h, label: h === 'IHS' ? 'IHS (integrated)' : 'RHS (riding / cold plate)' }))}
            onChange={(heatSink) => set({ heatSink })}
          />
          <div className="row2">
            <TextField label="Reach" value={o.reach} onChange={(reach) => onChange(withOpticReach(o, reach))} />
            {directAttachType(o.reach) && <p className="error">DAC / AEC / AOC are cables, not optics — create a Cable instead.</p>}
            <NumberField label="Max reach m" value={o.reachM} min={0} onChange={(reachM) => set({ reachM })} />
          </div>
          <TextField
            label={pigtail ? 'Fiber connector (from pigtail)' : 'Fiber connector'}
            value={o.fiberConnector}
            disabled={pigtail}
            onChange={(fiberConnector) => set({ fiberConnector })}
          />
          {connErr && <p className="error">{connErr}</p>}
        </Section>
        {pigtail && o.pigtail && (
          <PigtailSection p={o.pigtail} fiberError={fiberErr} onChange={(p) => onChange(withPigtail(o, p))} />
        )}
        <Section title="Power & weight">
          <div className="row2">
            <NumberField label="Power W" value={o.powerW} min={0} step={0.1} onChange={(powerW) => set({ powerW })} />
            <NumberField label="Weight kg" value={o.weightKg ?? 0} min={0} step={0.01} onChange={(weightKg) => set({ weightKg: weightKg || undefined })} />
          </div>
        </Section>
      </fieldset>
      <ExportJsonButton schema={OPTIC_SCHEMA} item={o} label="Export optic JSON" />
    </>
  );
}
