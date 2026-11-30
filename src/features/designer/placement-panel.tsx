import { useState } from 'react';
import type { Library } from '../../domain/library/library';
import type { Placement, RackDesign } from '../../domain/design/types';
import type { PortFace } from '../../domain/device/types';
import { formatHeight, formatPower } from '../../domain/units';
import { Button } from '../../ui/button';
import { Field, NumberField, Section, SelectField, TextField } from '../../ui/fields';
import { DeviceDrawing } from '../devices/drawing/device-drawing';
import { resolvePlacedPort } from '../../domain/design/optics';
import { defaultMount, placementProblem } from '../../domain/design/placement';
import type { DesignEditor } from './use-design-editor';
import { isRepeatable } from '../../domain/device/categories';
import { findProfile } from '../../domain/device/breakout';
import { findGroup, parsePortRef } from '../../domain/device/ports';
import { bomItem } from '../../domain/design/bom-items';
import { repeatCount, sizedDevice } from '../../domain/design/sizing';
import { sideAccepts } from '../../domain/rack/side-elements';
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
  const curPos = p.mount.kind === 'rack' ? p.mount.position : 1;
  const [posDraft, setPosDraft] = useState(() => String(curPos));
  const [posFocused, setPosFocused] = useState(false);
  const [prevPos, setPrevPos] = useState(curPos);
  if (curPos !== prevPos) {
    setPrevPos(curPos);
    if (!posFocused) setPosDraft(String(curPos));
  }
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
  const placed = sizedDevice(effectiveDevice, rack, p.repeat);
  const n = repeatCount(device, p.repeat);
  const mount = p.mount;
  const problem = design ? placementProblem(lib, design, device, mount, p.id) : undefined;
  const fallbackMount = problem && design ? defaultMount(lib, design, device) : undefined;
  const sideOptions = mount.kind === 'side'
    ? (() => {
        const valid = (rack?.sideElements ?? [])
          .filter((el) => sideAccepts(el, device))
          .flatMap((el) =>
            Array.from({ length: el.slots }, (_, i) => ({
              value: `${el.id}:${i + 1}`,
              label: el.slots > 1 ? `${el.name}, slot ${i + 1}` : el.name,
            })),
          );
        const curKey = `${mount.elementId}:${mount.slot}`;
        if (valid.some((o) => o.value === curKey)) return valid;
        const curLabel = rack?.sideElements.find((e) => e.id === mount.elementId)?.name ?? mount.elementId;
        return [{ value: curKey, label: `${curLabel}, slot ${mount.slot} (missing)` }, ...valid];
      })()
    : [];

  return (
    <>
      <Section title="Instance">
        <TextField label="Label" value={p.label} onChange={(label) => update((x) => ({ ...x, label }))} />
        <p className="muted">{`${placed.name}${n > 1 ? ` ×${n}` : ''} · ${formatHeight(placed.height)} · ${formatPower(deviceTypicalW(placed))}`}</p>
        {problem && <p className="warn">{`⚠ ${problem}`}</p>}
        {fallbackMount && (
          <Button onClick={() => onError(editor.moveTo(p.id, fallbackMount))}>
            {fallbackMount.kind === 'side'
              ? `Move to free side slot (${rack?.sideElements.find((e) => e.id === fallbackMount.elementId)?.name ?? fallbackMount.elementId}, slot ${fallbackMount.slot})`
              : `Move to free unit (${fallbackMount.position})`}
          </Button>
        )}
        {isRepeatable(device) && mount.kind === 'rack' && (
          <NumberField label={`Repeat (× ${formatHeight(sizedDevice(device, rack).height)} each)`} value={n} min={1}
            onChange={(r) => onError(editor.setRepeat(p.id, Math.max(1, Math.round(r))))} />
        )}
        {mount.kind === 'rack' ? (
          <div className="row2">
            <Field label="Bottom unit">
              <input
                type="number"
                min={1}
                value={posFocused ? posDraft : mount.position}
                onFocus={() => {
                  setPosFocused(true);
                  setPosDraft(String(mount.position));
                }}
                onChange={(e) => {
                  const raw = e.target.value;
                  const s = raw.trim();
                  if (s === '') {
                    setPosDraft(raw);
                    return;
                  }
                  const n = Number(s);
                  if (!Number.isFinite(n)) {
                    setPosDraft(raw);
                    return;
                  }
                  if (n < 1) {
                    setPosDraft('1');
                    onError(editor.moveTo(p.id, { ...mount, position: 1 }));
                    return;
                  }
                  const unit = Math.round(n);
                  setPosDraft(raw);
                  onError(editor.moveTo(p.id, { ...mount, position: unit }));
                }}
                onBlur={() => {
                  setPosFocused(false);
                  setPosDraft(String(mount.position));
                }}
              />
            </Field>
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
          onChange={(v) => update((x) => ({ ...x, breakoutProfileId: v || undefined }))}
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
