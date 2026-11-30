import { genderedConnector } from '../../domain/optics/connectors';
import type { Library } from '../../domain/library/library';
import type { CableEndpoint, RackDesign } from '../../domain/design/types';
import { cablePortRefs } from '../../domain/device/ports';
import { endpointLegs } from '../../domain/design/connectors';
import { isUnmountedPlacement } from '../../domain/design/placement';
import { SelectField } from '../../ui/fields';

interface Props {
  lib: Library;
  design: RackDesign;
  label: string;
  value: CableEndpoint;
  onChange(v: CableEndpoint): void;
}

/** Device + port + connector (leg) of one cable end. */
export function EndpointEditor({ lib, design, label, value, onChange }: Props) {
  const placement = design.placements.find((p) => p.id === value.placementId);
  const device = placement && lib.devices.get(placement.deviceId);
  const ports = device ? cablePortRefs(device) : [];
  const portOptions = value.portRef && !ports.includes(value.portRef) ? [...ports, value.portRef] : ports;
  const legs = endpointLegs(lib, design, value.placementId, value.portRef);
  const legOptions = legs
    ? Array.from({ length: legs.count }, (_, i) => ({ value: String(i + 1), label: `${i + 1} · ${genderedConnector(legs.connector, legs.cableGender)}` }))
    : [];
  const mountedPlacements = design.placements.filter((p) => !isUnmountedPlacement(lib, design, p));
  const deviceOptions = mountedPlacements.map((p) => ({
    value: p.id,
    label: `${p.label} · ${lib.devices.get(p.deviceId)?.name ?? ''}`,
  }));
  if (value.placementId && !mountedPlacements.some((p) => p.id === value.placementId)) {
    deviceOptions.unshift({
      value: value.placementId,
      label: placement
        ? `${placement.label} · ${lib.devices.get(placement.deviceId)?.name ?? ''} (unmounted)`
        : `${value.placementId} (missing)`,
    });
  }
  return (
    <div className="row3">
      <SelectField label={`${label} device`} value={value.placementId}
        options={deviceOptions.length ? deviceOptions : [{ value: '', label: 'none' }]}
        onChange={(placementId) => onChange({ placementId, portRef: '' })} />
      <SelectField label="Port" value={value.portRef}
        options={[{ value: '', label: 'any' }, ...portOptions.map((r) => ({ value: r, label: r }))]}
        onChange={(portRef) => {
          const n = endpointLegs(lib, design, value.placementId, portRef);
          onChange({ ...value, portRef, connector: n ? 1 : undefined });
        }} />
      <SelectField label="Connector" value={value.connector ? String(value.connector) : ''}
        options={legOptions.length ? legOptions : [{ value: '', label: legs === undefined && value.portRef ? 'none' : '—' }]}
        disabled={!legOptions.length}
        onChange={(v) => onChange({ ...value, connector: Number(v) || undefined })} />
    </div>
  );
}
