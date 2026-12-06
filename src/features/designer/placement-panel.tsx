import { useState } from 'react';
import type { Library } from '../../domain/library/library';
import type { Placement, RackDesign } from '../../domain/design/types';
import type { PortFace } from '../../domain/device/types';
import { formatHeight, formatPower } from '../../domain/units';
import { Button } from '../../ui/button';
import { NumberField, Section, SelectField, TextField } from '../../ui/fields';
import { DeviceDrawing } from '../devices/drawing/device-drawing';
import { placementPortCableProblems, pruneIncompatiblePlacementCables, resolvePlacedPort } from '../../domain/design/optics';
import { fitsSideSlot, placementProblem, recoveryMount, sideSlotOf } from '../../domain/design/placement';
import type { DesignEditor } from './use-design-editor';
import { isRepeatable } from '../../domain/device/categories';
import { findProfile } from '../../domain/device/breakout';
import { findGroup, parsePortRef } from '../../domain/device/ports';
import { bomItem } from '../../domain/design/bom-items';
import { repeatCount, sizedDevice } from '../../domain/design/sizing';
import { sideAccepts, sideSlotLabel } from '../../domain/rack/side-elements';
import { deviceTypicalW, withItemSpecs } from '../../domain/items/variants';
import { GroupOpticsEditor } from './group-optics-editor';
import { PortConfigEditor } from './port-config-editor';

interface Props {
  lib: Library;
  design?: RackDesign;
  placement: Placement;
  templateId: string;
  editor: DesignEditor;
  onRemoved(): void;
  /** Shows a rejected change (e.g. a filler grown into another device). */
  onError(message: string | undefined): void;
}

const faceOptions = [{ value: 'front' as PortFace, label: 'Front' }, { value: 'rear' as PortFace, label: 'Rear' }];

export function PlacementPanel({ lib, design, placement: p, templateId, editor, onRemoved, onError }: Props) {
  const [port, setPort] = useState<string>();
  const device = lib.devices.get(p.deviceId);
  if (!device) return <p className="muted">Unknown device {p.deviceId}</p>;
  const activePort = (() => {
    if (!port) return undefined;
    const ref = parsePortRef(port);
    const g = ref && ref.index >= 1 ? findGroup(device, ref.groupId) : undefined;
    return ref && g && ref.index <= g.count ? port : undefined;
  })();
  const update = (fn: (x: Placement) => Placement) => editor.updatePlacement(p.id, fn);
  const rack = lib.racks.get(templateId);
  const effectiveDevice = withItemSpecs(device, design ? bomItem(lib, design, device.id) : undefined);
  const placed = sizedDevice(effectiveDevice, rack, p.repeat, p.mount);
  const n = repeatCount(device, p.repeat, p.mount);
  const mount = p.mount;
  const problem = design ? placementProblem(lib, design, device, mount, p.id) : undefined;
  const portProblems = placementPortCableProblems(lib, device, p);
  const fallbackMount = problem && design ? recoveryMount(lib, design, p) : undefined;
  // Side slots the device fits (accepted category, tall enough), each with its unit range: "Sidepod L, slot 3 (RU 27–28)".
  const sideOptions = mount.kind === 'side' && rack
    ? (() => {
        const valid = rack.sideElements
          .filter((el) => sideAccepts(el, device))
          .flatMap((el) =>
            el.slots.flatMap((s, i) => (fitsSideSlot(device, s, rack)
              ? [{ value: `${el.id}:${i + 1}`, label: sideSlotLabel(el, i + 1, rack.unitSystem) }]
              : [])),
          );
        const curKey = `${mount.elementId}:${mount.slot}`;
        if (valid.some((o) => o.value === curKey)) return valid;
        const curEl = rack.sideElements.find((e) => e.id === mount.elementId);
        const curLabel = curEl && sideSlotOf(curEl, mount.slot) ? sideSlotLabel(curEl, mount.slot, rack.unitSystem) : `${curEl?.name ?? mount.elementId}, slot ${mount.slot}`;
        const status = curEl && sideSlotOf(curEl, mount.slot) ? 'incompatible' : 'missing';
        return [{ value: curKey, label: `${curLabel} (${status})` }, ...valid];
      })()
    : [];

  return (
    <>
      <Section title="Instance">
        <TextField label="Label" value={p.label} onChange={(label) => update((x) => ({ ...x, label }))} />
        <p className="muted">{`${placed.name}${n > 1 ? ` ×${n}` : ''} · ${formatHeight(placed.height)} · ${formatPower(deviceTypicalW(placed))}`}</p>
        {problem && <p className="warn">{`⚠ ${problem}`}</p>}
        {portProblems.map((msg, idx) => (
          <p key={`${idx}:${msg}`} className="warn">{`⚠ ${msg}`}</p>
        ))}
        {fallbackMount && (
          <Button onClick={() => onError(editor.moveTo(p.id, fallbackMount))}>
            {fallbackMount.kind === 'side'
              ? `Move to free side slot: ${(() => {
                const el = rack?.sideElements.find((e) => e.id === fallbackMount.elementId);
                return el && rack ? sideSlotLabel(el, fallbackMount.slot, rack.unitSystem) : `${fallbackMount.elementId}, slot ${fallbackMount.slot}`;
              })()}`
              : mount.kind === 'rack' && fallbackMount.face !== mount.face
                ? `Move to free unit (${fallbackMount.position}, ${fallbackMount.face === 'rear' ? 'Rear' : 'Front'})`
                : `Move to free unit (${fallbackMount.position})`}
          </Button>
        )}
        {isRepeatable(device) && mount.kind === 'rack' && (
          <NumberField label={`Repeat (× ${formatHeight(sizedDevice(device, rack).height)} each)`} value={n} min={1} commitOnBlur
            onChange={(r) => onError(editor.setRepeat(p.id, Math.max(1, Math.round(r))))} />
        )}
        {mount.kind === 'rack' ? (
          <div className="row2">
            <NumberField label="Bottom unit" value={mount.position} min={1} commitOnBlur
              onChange={(pos) => onError(editor.moveTo(p.id, { ...mount, position: Math.max(1, Math.round(pos)) }))} />
            <SelectField<PortFace> label="Face" value={mount.face} options={faceOptions}
              onChange={(face) => onError(editor.moveTo(p.id, { ...mount, face }))} />
          </div>
        ) : (
          <SelectField label="Side slot" value={`${mount.elementId}:${mount.slot}`} options={sideOptions}
            onChange={(v) => {
              const sep = v.lastIndexOf(':');
              if (sep > 0) onError(editor.moveTo(p.id, { kind: 'side', elementId: v.slice(0, sep), slot: Number(v.slice(sep + 1)) }));
            }} />
        )}
        <SelectField
          label="Breakout profile"
          value={p.breakoutProfileId ?? ''}
          options={[{ value: '', label: `Device default (${findProfile(device)?.name ?? 'native'})` }, ...device.breakoutProfiles.map((x) => ({ value: x.id, label: x.name }))]}
          onChange={(v) =>
            update((x) =>
              pruneIncompatiblePlacementCables(lib, device, { ...x, breakoutProfileId: v || undefined }),
            )
          }
        />
      </Section>
      <GroupOpticsEditor lib={lib} device={device} placement={p} onChange={update} />
      <Section title="Ports">
        <div className="mini-faceplate">
          <DeviceDrawing device={device} compact ctx={{
            lib,
            resolve: (r) => resolvePlacedPort(lib, device, p, r),
            selectedPorts: new Set(activePort ? [activePort] : []),
            onPortClick: (r) => setPort(r),
          }} />
        </div>
        {activePort ? (
          <PortConfigEditor lib={lib} device={device} placement={p} portRef={activePort} onChange={update} />
        ) : (
          <p className="muted">Click a port to override its breakout or optic.</p>
        )}
      </Section>
      <Button variant="danger" onClick={() => { editor.removePlacement(p.id); onRemoved(); }}>Remove device</Button>
    </>
  );
}
