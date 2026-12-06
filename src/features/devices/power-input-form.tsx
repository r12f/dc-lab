import type { DeviceDefinition, PduInput, PsuSpec } from '../../domain/device/types';
import { Button } from '../../ui/button';
import { NumberField, Section, SelectField, TextField } from '../../ui/fields';

interface Props {
  device: DeviceDefinition;
  onChange(device: DeviceDefinition): void;
}

const DEFAULT_PSU: PsuSpec = { count: 2, inlet: 'C14', ratedW: 1100 };
const DEFAULT_PDU: PduInput = { phases: 3, voltageV: 415, inputCurrentA: 32, inputPlug: 'IEC 60309 32A' };

/** PSUs (rear, split left/right) and PDU input feed. */
export function PowerInputForm({ device: d, onChange }: Props) {
  const psu = d.psus;
  const pdu = d.pdu;
  return (
    <Section title="Power input">
      {psu ? (
        <div className="card">
          <div className="row3">
            <NumberField label="PSUs" value={psu.count} min={0} commitOnBlur onChange={(count) => onChange({ ...d, psus: { ...psu, count: Math.max(0, count) } })} />
            <TextField label="Inlet" value={psu.inlet} onChange={(inlet) => onChange({ ...d, psus: { ...psu, inlet } })} />
            <NumberField label="Rated W" value={psu.ratedW} min={0} onChange={(ratedW) => onChange({ ...d, psus: { ...psu, ratedW: Math.max(0, ratedW) } })} />
          </div>
          <SelectField label="Arrangement" value={psu.layout ?? 'split'}
            options={[{ value: 'split', label: 'Split left / right' }, { value: 'row', label: 'One row' }]}
            onChange={(v) => onChange({ ...d, psus: { ...psu, layout: v === 'row' ? 'row' : undefined } })} />
          <Button variant="danger" onClick={() => {
            const { psus: _p, ...rest } = d;
            void _p;
            onChange(rest);
          }}>Remove PSUs</Button>
        </div>
      ) : (
        <Button onClick={() => onChange({ ...d, psus: DEFAULT_PSU })}>+ PSUs</Button>
      )}
      {d.category === 'pdu' && (pdu ? (
        <div className="card">
          <div className="row2">
            <SelectField label="Phases" value={String(pdu.phases)} options={[{ value: '1', label: '1-phase' }, { value: '3', label: '3-phase' }]}
              onChange={(v) => onChange({ ...d, pdu: { ...pdu, phases: Number(v) as 1 | 3 } })} />
            <NumberField label="Voltage V" value={pdu.voltageV} min={0} onChange={(voltageV) => onChange({ ...d, pdu: { ...pdu, voltageV: Math.max(0, voltageV) } })} />
          </div>
          <div className="row2">
            <NumberField label="Input A" value={pdu.inputCurrentA} min={0} onChange={(inputCurrentA) => onChange({ ...d, pdu: { ...pdu, inputCurrentA: Math.max(0, inputCurrentA) } })} />
            <TextField label="Input plug" value={pdu.inputPlug} onChange={(inputPlug) => onChange({ ...d, pdu: { ...pdu, inputPlug } })} />
          </div>
          <Button variant="danger" onClick={() => {
            const { pdu: _p, ...rest } = d;
            void _p;
            onChange(rest);
          }}>Remove PDU input</Button>
        </div>
      ) : (
        <Button onClick={() => onChange({ ...d, pdu: DEFAULT_PDU })}>+ PDU input</Button>
      ))}
    </Section>
  );
}
