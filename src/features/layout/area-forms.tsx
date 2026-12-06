import { coloOfBand, findColo, isDcLayout, type Aisle, type CableTray, type Colo, type DcLayout, type Facility, type FacilityKind, type Rect } from '../../domain/layout/types';
import { newColo } from '../../domain/layout/factory';
import type { LayoutEditor } from './use-layout-editor';
import type { Library } from '../../domain/library/library';
import { categoryPickerLabel } from '../../domain/device/categories';
import { FACILITY_ITEM_CATEGORIES, facilityCapacityKw, facilityUnknownDeviceWarning } from '../../domain/layout/facility-load';
import { BatchNumber, BatchSelect, BatchText, common, isMixed } from './batch-fields';

export function RectFields({ rect, onChange }: { rect: Rect; onChange(patch: Partial<Rect>): void }) {
  return (
    <>
      <div className="row2">
        <BatchNumber label="X mm" value={rect.x} min={0} onChange={(x) => onChange({ x })} />
        <BatchNumber label="Y mm" value={rect.y} min={0} onChange={(y) => onChange({ y })} />
      </div>
      <div className="row2">
        <BatchNumber label="Width mm" value={rect.widthMm} min={1} onChange={(widthMm) => onChange({ widthMm })} />
        <BatchNumber label="Depth mm" value={rect.depthMm} min={1} onChange={(depthMm) => onChange({ depthMm })} />
      </div>
    </>
  );
}

const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

export function AisleForm({ aisles, editor }: { aisles: Aisle[]; editor: LayoutEditor }) {
  const set = (patch: Partial<Aisle>) => editor.updateElements<Aisle>('aisles', ids(aisles), patch);
  const cross = aisles.every((a) => a.cross);
  return (
    <>
      <div className="row2">
        <BatchSelect<Aisle['kind']> label={cross ? 'Cross aisle' : 'Aisle'} value={common(aisles, 'kind')}
          options={[{ value: 'cold', label: 'Cold' }, { value: 'hot', label: 'Hot' }]} onChange={(kind) => set({ kind })} />
        <BatchNumber label={cross ? 'Width (north–south) mm' : 'Width mm'} value={common(aisles, 'widthMm')} min={100} onChange={(widthMm) => set({ widthMm })} />
      </div>
      {cross && <p className="muted">Runs east–west across the rack area between two row blocks.</p>}
    </>
  );
}

/** Name of a band: "Row 3", "cold aisle 2", "cross aisle 1". */
export function bandName(src: Colo | DcLayout, id: string): string {
  const c = isDcLayout(src) ? (coloOfBand(src, id) ?? findColo(src) ?? newColo()) : src;
  const row = c.rows.find((r) => r.id === id);
  if (row) return row.name;
  const a = c.aisles.find((x) => x.id === id);
  if (!a) return id;
  const same = c.sequence.filter((x) => c.aisles.some((y) => y.id === x && !!y.cross === !!a.cross));
  return `${a.cross ? 'cross' : a.kind} aisle ${same.indexOf(id) + 1}`;
}

export function TrayForm({ trays, colo: coloProp, layout, editor }: { trays: CableTray[]; colo?: Colo; layout?: DcLayout; editor: LayoutEditor }) {
  const colo = coloProp ?? (layout && findColo(layout)) ?? newColo();
  const set = (patch: Partial<CableTray>) => editor.updateElements<CableTray>('trays', ids(trays), patch);
  const floating = trays.every((t) => t.floating);
  if (floating) {
    const one = trays.length === 1 ? trays[0] : undefined;
    // Bands of the sequence, cross aisles left out (a floating tray spans rows / aisles of row blocks).
    const bands = colo.sequence.filter((id) => !colo.aisles.find((a) => a.id === id)?.cross)
      .map((id) => ({ value: id, label: bandName(colo, id) }));
    return (
      <>
        <div className="row3">
          <BatchSelect<CableTray['kind']> label="Floating tray" value={common(trays, 'kind')}
            options={[{ value: 'data', label: 'Data' }, { value: 'power', label: 'Power' }]} onChange={(kind) => set({ kind })} />
          <BatchNumber label="Width mm" value={common(trays, 'widthMm')} min={50} commitOnBlur onChange={(widthMm) => set({ widthMm })} />
          {one && <BatchNumber label="Y mm (north edge)" value={one.y} min={0} max={Math.max(0, colo.room.depthMm - one.widthMm)} onChange={(y) => set({ y })} />}
        </div>
        {one && (
          <div className="row2">
            <BatchSelect label="From (west)" value={one.fromId} options={bands} onChange={(fromId) => set({ fromId })} />
            <BatchSelect label="To (east)" value={one.toId} options={bands} onChange={(toId) => set({ toId })} />
          </div>
        )}
        <p className="muted">Runs across the rows over the rack tops, from one row / aisle to another. Drag it north–south.</p>
      </>
    );
  }
  const normalizedOffsets = trays.map((t) => ({ offsetMm: t.offsetMm ?? 0 }));
  const offsetMixed = isMixed(normalizedOffsets, 'offsetMm');
  const sharedOffset = offsetMixed ? undefined : normalizedOffsets[0]?.offsetMm;
  return (
    <>
      <div className="row3">
        <BatchSelect<CableTray['kind']> label="Tray" value={common(trays, 'kind')}
          options={[{ value: 'data', label: 'Data' }, { value: 'power', label: 'Power' }]} onChange={(kind) => set({ kind })} />
        <BatchNumber label="Width mm" value={common(trays, 'widthMm')} min={50} onChange={(widthMm) => set({ widthMm })} />
        <BatchNumber label="Offset mm (+ east/south)" value={sharedOffset} mixed={offsetMixed}
          onChange={(offsetMm) => set({ offsetMm: offsetMm || undefined })} />
      </div>
      {trays.length === 1 && (
        <BatchSelect label="Runs along" value={trays[0].overId}
          options={colo.sequence.filter((id) => colo.aisles.some((a) => a.id === id)).map((id) => ({ value: id, label: bandName(colo, id) }))}
          onChange={(overId) => editor.moveTray(trays[0].id, overId)} />
      )}
      <p className="muted">Runs along an aisle or cross aisle. Drag it onto another one.</p>
    </>
  );
}

const facilityKinds: { value: FacilityKind; label: string }[] = [
  { value: 'pdu', label: 'PDU / power' }, { value: 'cooling', label: 'Cooling (CRAH/CDU)' }, { value: 'other', label: 'Other' },
];

export function FacilityForm({ lib, facilities, colo: coloProp, layout, editor }: {
  lib: Library;
  facilities: Facility[];
  colo?: Colo;
  layout?: DcLayout;
  editor: LayoutEditor;
}) {
  const colo = coloProp ?? (layout && findColo(layout));
  const set = (patch: Partial<Facility>) => editor.updateElements<Facility>('facilities', ids(facilities), patch);
  const one = facilities.length === 1 ? facilities[0] : undefined;
  const kind = common(facilities, 'kind');
  const cats = kind ? FACILITY_ITEM_CATEGORIES[kind] : undefined;
  const items = cats ? lib.devices.items().filter((d) => cats.includes(d.category)) : [];
  const validItemIds = new Set(items.map((d) => d.id));
  const normalizedDevices = facilities.map((f) => ({
    deviceId: f.deviceId ?? '',
  }));
  const deviceMixed = isMixed(normalizedDevices, 'deviceId');
  const sharedDeviceId = deviceMixed ? undefined : (normalizedDevices[0]?.deviceId ?? '');
  const sharedDevice = sharedDeviceId && !validItemIds.has(sharedDeviceId) ? lib.devices.get(sharedDeviceId) : undefined;
  const missingItemOption =
    sharedDeviceId && !validItemIds.has(sharedDeviceId)
      ? [
          {
            value: sharedDeviceId,
            label: sharedDevice ? `${sharedDevice.name} (incompatible)` : `${sharedDeviceId} (not in Devices)`,
          },
        ]
      : [];
  const unknownWarnings = facilities
    .map((f) => facilityUnknownDeviceWarning(lib, f))
    .filter((w): w is string => Boolean(w));
  const itemMax = one ? facilityCapacityKw(lib, { ...one, capacityKw: undefined }) : undefined;
  const capacityMixed = isMixed(facilities, 'capacityKw');
  const sharedCapacity = common(facilities, 'capacityKw');
  const maxX = colo && one ? Math.max(0, colo.room.widthMm - one.widthMm) : undefined;
  const maxY = colo && one ? Math.max(0, colo.room.depthMm - one.depthMm) : undefined;
  return (
    <>
      <div className="row2">
        {one && <BatchText label="Name" value={one.name} onChange={(name) => set({ name })} />}
        <BatchSelect<FacilityKind> label="Kind" value={common(facilities, 'kind')} options={facilityKinds} onChange={(kind) => set({ kind })} />
      </div>
      {one && (
        <div className="row2">
          <BatchNumber label="X mm" value={one.x} min={0} max={maxX} onChange={(x) => set({ x })} />
          <BatchNumber label="Y mm" value={one.y} min={0} max={maxY} onChange={(y) => set({ y })} />
        </div>
      )}
      <div className="row3">
        <BatchNumber label="Width mm" value={common(facilities, 'widthMm')} min={1} commitOnBlur onChange={(widthMm) => set({ widthMm })} />
        <BatchNumber label="Depth mm" value={common(facilities, 'depthMm')} min={1} commitOnBlur onChange={(depthMm) => set({ depthMm })} />
        <BatchNumber
          label={`Max power kW${itemMax !== undefined && !capacityMixed && sharedCapacity === undefined ? ` (item: ${itemMax})` : ''}`}
          value={sharedCapacity}
          mixed={capacityMixed}
          min={0}
          onChange={(capacityKw) => set({ capacityKw })}
          onClear={() => set({ capacityKw: undefined })}
        />
      </div>
      {cats && (
        <BatchSelect
          label={kind === 'pdu' ? 'DC PDU item' : 'Cooling item'}
          value={sharedDeviceId}
          mixed={deviceMixed}
          options={[{ value: '', label: '(none)' }, ...missingItemOption, ...items.map((d) => ({ value: d.id, label: d.name }))]}
          onChange={(deviceId) => set({ deviceId: deviceId || undefined })}
        />
      )}
      {unknownWarnings.map((w, idx) => (
        <p key={`${idx}:${w}`} className="warn">{`⚠ ${w}`}</p>
      ))}
      {cats && items.length === 0 && (
        <p className="muted">
          {`No matching devices yet. Create a device in Devices with Category set to ${cats.map(categoryPickerLabel).join(' or ')}.`}
        </p>
      )}
      {cats && <p className="muted">Max power empty = the item's capacity. Loads are computed from the linked rows / hot aisles.</p>}
    </>
  );
}
