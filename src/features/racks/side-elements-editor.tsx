import { Fragment, useState } from 'react';
import { normalizeRack, type RackTemplate } from '../../domain/rack/types';
import {
  acceptsLabel, elementsOn, FACE_LABELS, newSideElement, nextFreeSideSlot, overallWidthMm, SIDE_PRESET_IDS, SIDE_PRESETS,
  sideSlotProblem, unitRangeLabel, type SideElement, type SideFaces, type SideName, type SidePresetId, type SideSlot,
} from '../../domain/rack/side-elements';
import { DEVICE_CATEGORIES, traitsOf } from '../../domain/device/categories';
import type { DeviceCategory } from '../../domain/device/types';
import { uniqueId } from '../../domain/ids';
import { Button } from '../../ui/button';
import { NumberField, NumberInput, Section, SelectField, TextField } from '../../ui/fields';

interface Props {
  rack: RackTemplate;
  onChange(rack: RackTemplate): void;
  selectedId?: string;
  onSelect(id: string | undefined): void;
}

const presetOptions = SIDE_PRESET_IDS.map((k) => ({ value: k, label: SIDE_PRESETS[k].label }));
const faceOptions = (Object.keys(FACE_LABELS) as SideFaces[]).map((k) => ({ value: k, label: FACE_LABELS[k] }));
const ANY = 'any';
const NONE = 'none';
const SOME = 'some';
const acceptOptions = [
  { value: ANY, label: 'Any device' }, { value: NONE, label: 'Nothing (space only)' }, { value: SOME, label: 'Only these categories…' },
];
const rackCategories = DEVICE_CATEGORIES.filter((c) => !traitsOf(c).facility);

const slotProblems = (el: SideElement, rack: RackTemplate) => el.slots.map((_, i) => sideSlotProblem(el, i + 1, rack));

/**
 * The element's slots, one compact row each: number, unit range, bottom unit, height, ✕. Problems (outside the rack,
 * overlapping another slot) mark the range in red with the reason as tooltip — rows never move or grow.
 */
function SlotList({ el, rack, set }: { el: SideElement; rack: RackTemplate; set(patch: Partial<SideElement>): void }) {
  const sys = rack.unitSystem;
  const next = nextFreeSideSlot(el, rack.units);
  const problems = slotProblems(el, rack);
  const update = (i: number, patch: Partial<SideSlot>) => set({ slots: el.slots.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  return (
    <div className="side-slots">
      <div className="side-slots-head">
        <span className="field-label">{`Slots (${el.slots.length})`}</span>
        <Button disabled={!next}
          title={next ? `Add a 1${sys} slot at ${sys} ${next.position}, the highest unit without a slot` : 'Every unit already has a slot'}
          onClick={() => next && set({ slots: [...el.slots, next] })}>+ Slot</Button>
      </div>
      {el.slots.length > 0 && (
        <div className="side-slot-grid">
          <span className="head">#</span><span className="head">Units</span><span className="head">{sys}</span><span className="head">Height</span><span />
          {el.slots.map((s, i) => (
            <Fragment key={i}>
              <span className="num">{i + 1}</span>
              <span className={`range${problems[i] ? ' bad' : ''}`} title={problems[i]}>{`${problems[i] ? '⚠ ' : ''}${unitRangeLabel(s, sys)}`}</span>
              <NumberInput ariaLabel={`Slot ${i + 1} bottom ${sys}`} value={s.position} min={1} step={1} commitOnBlur
                onChange={(position) => update(i, { position: Math.max(1, Math.round(position)) })} />
              <NumberInput ariaLabel={`Slot ${i + 1} height`} value={s.units} min={1} step={1} commitOnBlur
                onChange={(units) => update(i, { units: Math.max(1, Math.round(units)) })} />
              <Button className="btn-icon" variant="danger" aria-label={`Remove slot ${i + 1}`}
                title={`Remove slot ${i + 1} (later slots renumber)`}
                onClick={() => set({ slots: el.slots.filter((_, j) => j !== i) })}>✕</Button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

function ElementForm({ el, rack, set }: { el: SideElement; rack: RackTemplate; set(patch: Partial<SideElement>): void }) {
  const [keepSomeWhenEmpty, setKeepSomeWhenEmpty] = useState(false);
  const mode = !el.accepts ? ANY : el.accepts.length > 0 ? SOME : keepSomeWhenEmpty ? SOME : NONE;
  const toggle = (c: DeviceCategory) => {
    const cur = el.accepts ?? [];
    const next = cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c];
    setKeepSomeWhenEmpty(next.length === 0);
    set({ accepts: next });
  };
  return (
    <>
      <TextField label="Name" value={el.name} onChange={(name) => set({ name })} />
      <div className="row3">
        <NumberField label="Width mm" value={el.widthMm} min={1} onChange={(widthMm) => set({ widthMm: Math.max(1, widthMm) })} />
        <NumberField label="Depth mm" value={el.depthMm} min={10} onChange={(depthMm) => set({ depthMm: Math.max(10, depthMm) })} />
        <NumberField label="Weight kg" value={el.weightKg} min={0} onChange={(weightKg) => set({ weightKg: Math.max(0, weightKg) })} />
      </div>
      <div className="row2">
        <SelectField<SideFaces> label="Faces" value={el.faces} options={faceOptions} onChange={(faces) => set({ faces })} />
        <SelectField label="Accepts" value={mode} options={acceptOptions}
          onChange={(m) => {
            setKeepSomeWhenEmpty(false);
            set({ accepts: m === ANY ? undefined : m === NONE ? [] : (el.accepts?.length ? el.accepts : ['pdu']) });
          }} />
      </div>
      {mode === SOME && (
        <div className="check-grid">
          {rackCategories.map((c) => (
            <label key={c} className="check">
              <input type="checkbox" checked={!!el.accepts?.includes(c)} onChange={() => toggle(c)} />
              <span>{traitsOf(c).label}</span>
            </label>
          ))}
        </div>
      )}
      <label className="check" title="Between the rails and the side panel: adds no width to the rack footprint">
        <input type="checkbox" checked={!!el.inside} onChange={(e) => set({ inside: e.target.checked || undefined })} />
        <span>Inside the rack enclosure (adds no width)</span>
      </label>
      <SlotList el={el} rack={rack} set={set} />
    </>
  );
}

/** Add, edit, reorder and remove boxes on each side of the rack. */
export function SideElementsEditor({ rack, onChange, selectedId, onSelect }: Props) {
  const [kind, setKind] = useState<SidePresetId>('sidepod');
  const list = rack.sideElements;
  const setList = (sideElements: SideElement[]) => onChange(normalizeRack({ ...rack, sideElements }));
  const add = (side: SideName) => {
    const el = newSideElement(
      uniqueId(`${kind}-${side}`, list.map((e) => e.id)),
      kind,
      side,
      rack,
      list.map((e) => e.name),
    );
    setList([...list, el]);
    onSelect(el.id);
  };
  const update = (id: string, patch: Partial<SideElement>) => setList(list.map((e) => (e.id === id ? { ...e, ...patch } : e)));
  /** Swaps with the neighbour on the same side; -1 = toward the rack body. */
  const move = (el: SideElement, dir: -1 | 1) => {
    const same = elementsOn(list, el.side);
    const other = same[same.indexOf(el) + dir];
    if (!other) return;
    const a = list.indexOf(el);
    const b = list.indexOf(other);
    const next = [...list];
    [next[a], next[b]] = [next[b], next[a]];
    setList(next);
  };

  return (
    <Section title="Side elements">
      <div className="row3">
        <SelectField<SidePresetId> label="New (preset)" value={kind} options={presetOptions} onChange={setKind} />
        <Button onClick={() => add('left')}>+ Left</Button>
        <Button onClick={() => add('right')}>+ Right</Button>
      </div>
      <p className="muted">{`A side space is a box of some width: it accepts some devices (or none), is open to the front, rear or both, and adds its width to the rack unless inside the enclosure. Each slot is a mounting position at its own ${rack.unitSystem} range. Overall width: ${overallWidthMm(rack.widthMm, list)} mm. Presets only fill in starting values.`}</p>
      {(['left', 'right'] as const).map((side) => elementsOn(list, side).map((el, i, same) => {
        const bad = slotProblems(el, rack).some(Boolean);
        return (
          <details key={el.id} className="card" open={el.id === selectedId}
            onToggle={(e) => {
              if (e.currentTarget.open) {
                if (selectedId !== el.id) onSelect(el.id);
              } else if (selectedId === el.id) {
                onSelect(undefined);
              }
            }}>
            <summary>{`${side === 'left' ? 'L' : 'R'}${i + 1} · ${el.name} · ${el.widthMm} mm${el.inside ? ' (inside)' : ''} · ${FACE_LABELS[el.faces]} · takes ${acceptsLabel(el)} · ${el.slots.length} slot${el.slots.length === 1 ? '' : 's'}${bad ? ' ⚠' : ''}`}</summary>
            <ElementForm el={el} rack={rack} set={(patch) => update(el.id, patch)} />
            <div className="row3">
              <Button disabled={i === 0} onClick={() => move(el, -1)} title="Move toward the rack body">Inward</Button>
              <Button disabled={i === same.length - 1} onClick={() => move(el, 1)} title="Move away from the rack body">Outward</Button>
              <Button variant="danger" onClick={() => { setList(list.filter((x) => x.id !== el.id)); onSelect(undefined); }}>Remove</Button>
            </div>
          </details>
        );
      }))}
    </Section>
  );
}
