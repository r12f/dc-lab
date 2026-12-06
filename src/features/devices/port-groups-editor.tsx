import { useState } from 'react';
import { formatGbps } from '../../domain/units';
import type { ConnectorLayout, DeviceDefinition, OpticalEngine, Phase, PortFace, PortGroup, PortRole } from '../../domain/device/types';
import { FORM_FACTORS, formFactorSpec, HEAT_SINKS, heatSinkOf, type HeatSink } from '../../domain/ports/form-factors';
import { newPortGroup } from '../../domain/device/factory';
import { normalizePortGroup, PSU_GROUP_ID, supportsBreakoutModes } from '../../domain/device/ports';
import { pruneDeviceProfileSettings } from '../../domain/device/port-settings';
import { PORT_ROLES, ROLE_TRAITS } from '../../domain/device/roles';
import { uniqueId } from '../../domain/ids';
import { groupConnector } from '../../domain/device/port-label';
import { isMultiFiber } from '../../domain/optics/connectors';
import type { ConnectorGender } from '../../domain/optics/types';
import { Button } from '../../ui/button';
import { Field, NumberField, Section, SelectField, TextField } from '../../ui/fields';

interface Props {
  device: DeviceDefinition;
  onChange(device: DeviceDefinition): void;
}

/** Parse a comma-separated string list (`Supported reaches`, `Breakout modes`), trimming each entry and dropping blanks. */
export function parseCommaStrings(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Parse comma-separated non-negative decimal integers (`Empty cells`), ignoring blank or non-integer segments. */
export function parseNonNegativeInts(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!/^\d+$/.test(s)) continue;
    const n = Number(s);
    if (Number.isSafeInteger(n)) out.push(n);
  }
  return out;
}

/** Parse comma-separated positive decimal integers (`Port numbers in fill order`), ignoring blank, zero, or non-integer segments. */
export function parsePositiveInts(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!/^\d+$/.test(s)) continue;
    const n = Number(s);
    if (Number.isSafeInteger(n) && n > 0) out.push(n);
  }
  return out;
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
}

function CommaListField<T extends string | number>({ label, items, parse, onChange, disabled }: CommaListFieldProps<T>) {
  const [draft, setDraft] = useState<{ raw: string; parsed: readonly T[] }>();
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

const genderOptions: { value: '' | ConnectorGender; label: string }[] = [
  { value: '', label: '— not set —' }, { value: 'male', label: 'Male (pinned plug)' }, { value: 'female', label: 'Female (unpinned plug)' },
];
const orderOptions = [
  { value: 'column-major', label: 'Columns, top down' },
  { value: 'column-major:up', label: 'Columns, bottom up' },
  { value: 'row-major', label: 'Rows, top down' },
  { value: 'row-major:up', label: 'Rows, bottom up' },
];
const faceOptions = [{ value: 'front' as PortFace, label: 'Front' }, { value: 'rear' as PortFace, label: 'Rear' }];
const roleOptions = PORT_ROLES.map((r) => ({ value: r, label: ROLE_TRAITS[r].label }));
const PHASES: Phase[] = ['L1', 'L2', 'L3', 'L1-L2', 'L2-L3', 'L3-L1'];
const phaseOptions = [{ value: '', label: '—' }, ...PHASES.map((p) => ({ value: p, label: p }))];

/** Registry form factors grouped by kind; keeps an unknown current value selectable. */
function formFactorOptions(current: string) {
  const ids = FORM_FACTORS.map((f) => f.id);
  const list = ids.includes(current) ? ids : [current, ...ids];
  return list.map((id) => ({ value: id, label: `${id} (${formFactorSpec(id).kind})` }));
}

const engineOptions: { value: '' | OpticalEngine; label: string }[] = [
  { value: '', label: 'None (passive / adapter)' },
  { value: 'cpo', label: 'CPO (co-packaged)' },
  { value: 'npo', label: 'NPO (near-packaged)' },
];

function EngineFields({ group, set }: { group: PortGroup; set(p: Partial<PortGroup>): void }) {
  return (
    <div className={group.opticalEngine ? 'row2' : undefined}>
      <SelectField<'' | OpticalEngine> label="Optical engine" value={group.opticalEngine ?? ''} options={engineOptions}
        onChange={(v) => set({ opticalEngine: (v || undefined) as OpticalEngine | undefined })} />
      {group.opticalEngine && (
        <CommaListField label="Supported reaches" items={group.reaches ?? []} parse={parseCommaStrings}
          onChange={(reaches) => set({ reaches: reaches.length ? reaches : undefined })} />
      )}
    </div>
  );
}

function OutletFields({ group, set }: { group: PortGroup; set(p: Partial<PortGroup>): void }) {
  return (
    <div className="row3">
      <TextField label="Bank" value={group.bank ?? ''} onChange={(bank) => set({ bank: bank || undefined })} />
      <SelectField label="Phase" value={group.phase ?? ''} options={phaseOptions}
        onChange={(v) => set({ phase: (v || undefined) as Phase | undefined })} />
      <NumberField label="Breaker A" value={group.breakerA ?? 0} min={0} onChange={(breakerA) => set({ breakerA: breakerA || undefined })} />
    </div>
  );
}

function PortGroupForm({
  group,
  takenIds,
  onChange,
  onRemove,
}: {
  group: PortGroup;
  takenIds: readonly string[];
  onChange(g: PortGroup): void;
  onRemove(): void;
}) {
  const set = (patch: Partial<PortGroup>) => onChange(normalizePortGroup({ ...group, ...patch }));
  const pluggable = ROLE_TRAITS[group.role].pluggable;
  const isFiber = formFactorSpec(group.formFactor).kind === 'fiber';
  const hasCableGender = isFiber && isMultiFiber(group.formFactor);
  return (
    <details className="card" open={false}>
      <summary>{`${group.label}${group.passThrough ? ' ⇄' : ''} · ${group.count}x ${groupConnector(group)}${group.heatSink ? ` ${group.heatSink}` : ''}${group.opticalEngine ? ` ${group.opticalEngine.toUpperCase()}` : ''}${group.speedGbps ? ` ${formatGbps(group.speedGbps)}` : ''} · ${group.face}`}</summary>
      <div className="row2">
        <TextField label="Label" value={group.label} onChange={(label) => set({ label })} />
        <SelectField<PortRole> label="Role" value={group.role} options={roleOptions} onChange={(role) => set({ role })} />
      </div>
      <div className="row3">
        <SelectField label="Form factor" value={group.formFactor} options={formFactorOptions(group.formFactor)}
          onChange={(formFactor) => set({ formFactor })} />
        <NumberField label="Count" value={group.count} min={0} commitOnBlur onChange={(count) => set({ count })} />
        <NumberField label="Speed G" value={group.speedGbps} min={0} onChange={(speedGbps) => set({ speedGbps })} />
      </div>
      <div className="row3">
        <SelectField<PortFace> label="Face" value={group.face} options={faceOptions} onChange={(face) => set({ face })} />
        <NumberField label="Rows" value={group.rows} min={1} onChange={(rows) => set({ rows })} />
        <NumberField label="Lanes" value={group.lanes} min={1} onChange={(lanes) => set({ lanes })} />
      </div>
      <CommaListField label="Empty cells (column-major grid indices, e.g. 2, 3, 4, 5)" items={group.holes ?? []}
        parse={parseNonNegativeInts}
        onChange={(holes) => set({ holes: holes.length ? holes : undefined })} />
      <div className="row3">
        <SelectField<string> label="Port order" value={`${group.fill ?? 'column-major'}${group.bottomUp ? ':up' : ''}`}
          options={orderOptions} onChange={(v) => {
            const [fill, up] = v.split(':');
            set({ fill: fill === 'row-major' ? 'row-major' : undefined, bottomUp: up ? true : undefined });
          }} />
        <NumberField label="Ports per number (1A, 1B…)" value={group.subPorts ?? 1} min={1}
          onChange={(n) => set({ subPorts: n > 1 ? n : undefined })} />
        <NumberField label="First number" value={group.firstNumber ?? 1} min={0}
          onChange={(n) => set({ firstNumber: n !== 1 ? n : undefined })} />
      </div>
      <NumberField label="Face row (0 = top; groups of a row run left to right)" value={group.faceRow ?? 0} min={0}
        onChange={(n) => set({ faceRow: n > 0 ? n : undefined })} />
      <label className="checkbox">
        <input type="checkbox" checked={!!group.passThrough}
          onChange={(e) => set({ passThrough: e.target.checked ? { rearId: uniqueId(`${group.id}-r`, takenIds) } : undefined })} />
        Pass-through (each port continues to the same port on the other face — patch panel / fiber housing adapters, RJ45 couplers)
      </label>
      {group.passThrough && (
        <div className={hasCableGender ? 'row3' : 'row2'}>
          <TextField label="Other face group id" value={group.passThrough.rearId}
            onChange={(rearId) => set({ passThrough: { ...group.passThrough!, rearId } })} />
          <TextField label="Other face label" value={group.passThrough.rearLabel ?? ''}
            onChange={(v) => set({ passThrough: { ...group.passThrough!, rearLabel: v || undefined } })} />
          {hasCableGender && (
            <SelectField<'' | ConnectorGender> label="Other face takes" value={group.passThrough.rearCableGender ?? ''}
              options={[{ value: '', label: '— same as this face —' }, ...genderOptions.slice(1)]}
              onChange={(g) => set({ passThrough: { ...group.passThrough!, rearCableGender: g || undefined } })} />
          )}
        </div>
      )}
      <label className="checkbox">
        <input type="checkbox" checked={!!group.rightToLeft} onChange={(e) => set({ rightToLeft: e.target.checked || undefined })} />
        Mirrored left to right (a pass-through group's other face is mirrored automatically)
      </label>
      <CommaListField label="Port numbers in fill order (blank = 1, 2, 3…; e.g. 1, 2, 3, 4, 5, 6, 10, 7, 8, 9)"
        items={group.portNumbers ?? []} parse={parsePositiveInts}
        onChange={(nums) => set({ portNumbers: nums.length ? nums : undefined })} />
      {(pluggable || group.role === 'laser') && formFactorSpec(group.formFactor).kind === 'cage' && (
        <SelectField<HeatSink> label="Heat sink (module must match)" value={heatSinkOf(group)}
          options={HEAT_SINKS.map((h) => ({ value: h, label: h === 'IHS' ? 'IHS (integrated)' : 'RHS (riding / cold plate)' }))}
          onChange={(heatSink) => set({ heatSink })} />
      )}
      {supportsBreakoutModes(group) && (
        <CommaListField label="Breakout modes (e.g. 2x400G, 4x200G)" items={group.breakoutModes}
          parse={parseCommaStrings}
          onChange={(breakoutModes) => set({ breakoutModes })} />
      )}
      {hasCableGender && (
        <SelectField<'' | ConnectorGender> label="Takes cable connector" value={group.cableGender ?? ''}
          options={genderOptions} onChange={(g) => set({ cableGender: g || undefined })} />
      )}
      {isFiber && (
        <div className="row2">
          <NumberField label="Connectors per port" value={group.connectorsPerPort ?? 1} min={1} commitOnBlur
            onChange={(n) => set({ connectorsPerPort: n > 1 ? n : undefined })} />
          <SelectField<ConnectorLayout> label="Connector layout" value={group.connectorLayout ?? 'side-by-side'}
            options={[
              { value: 'side-by-side', label: 'Side by side (1 left)' },
              { value: 'stacked', label: 'Stacked (1 at the bottom)' },
              { value: 'stacked-top-down', label: 'Stacked (1 at the top)' },
            ]}
            onChange={(v) => set({ connectorLayout: v === 'side-by-side' ? undefined : v })} />
        </div>
      )}
      {isFiber && <EngineFields group={group} set={set} />}
      {group.role === 'outlet' && <OutletFields group={group} set={set} />}
      <Button variant="danger" onClick={onRemove}>Remove group</Button>
    </details>
  );
}

export function PortGroupsEditor({ device, onChange }: Props) {
  // Derived other-face groups of pass-through groups are not edited (they follow their group); ids of both taken.
  const own = device.ports.filter((g) => !g.passThroughOf);
  const takenIds = [
    PSU_GROUP_ID,
    ...own.map((g) => g.id),
    ...own.flatMap((g) => (g.passThrough?.rearId.trim() ? [g.passThrough.rearId.trim()] : [])),
  ];
  const setPorts = (ports: PortGroup[]) => onChange(pruneDeviceProfileSettings({ ...device, ports }));
  const add = () => setPorts([...own, newPortGroup(uniqueId('ports', takenIds))]);
  return (
    <Section title="Port groups" actions={<Button onClick={add}>+ Group</Button>}>
      {own.map((g) => (
        <PortGroupForm key={`${device.id}:${g.id}`} group={g}
          takenIds={takenIds}
          onChange={(ng) => setPorts(own.map((x) => (x.id === g.id ? ng : x)))}
          onRemove={() => setPorts(own.filter((x) => x.id !== g.id))} />
      ))}
    </Section>
  );
}
