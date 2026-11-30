import type { Library } from '../../domain/library/library';
import type { CableEndpoint, CableRoute, CableRun, RackDesign } from '../../domain/design/types';
import type { CableEnd } from '../../domain/optics/types';
import { estimateLengthM } from '../../domain/design/cabling';
import { cableIssues, trimEndpointsForEndCount } from '../../domain/design/connectors';
import { expandPlacements, findPlacementInstance, isUnmountedPlacementInstance } from '../../domain/design/placement';
import { isFiber } from '../../domain/optics/cable-types';
import { cableSummary, describeEnd, fiberMap } from '../../domain/optics/fiber-map';
import { Button } from '../../ui/button';
import { NumberField, SelectField } from '../../ui/fields';
import { variantLabel } from '../../domain/items/variants';
import { GENERIC_SUFFIX } from '../../domain/items/types';
import type { DesignEditor } from './use-design-editor';
import { EndpointEditor } from './endpoint-editor';

const routeOptions: { value: CableRoute; label: string }[] = [
  { value: 'left', label: 'Left side' }, { value: 'right', label: 'Right side' },
];

interface Props {
  lib: Library;
  design: RackDesign;
  editor: DesignEditor;
  c: CableRun;
}

/** Endpoints of one cable end; connectors can be added up to the end's connector count. */
function EndList({ lib, design, side, end, eps, onChange }: {
  lib: Library; design: RackDesign; side: 'A' | 'B'; end: CableEnd | undefined; eps: CableEndpoint[]; onChange(eps: CableEndpoint[]): void;
}) {
  const max = end?.count ?? 1;
  const hasRack = Boolean(lib.racks.get(design.templateId));
  const add = () => {
    const prev = eps[eps.length - 1];
    const prevPl = prev && findPlacementInstance(lib, design, prev.placementId);
    const expanded = expandPlacements(lib, design);
    const fallbackId =
      (hasRack ? expanded.find((p) => !isUnmountedPlacementInstance(lib, design, p.id))?.id : undefined) ??
      expanded[0]?.id ??
      '';
    const nextEp =
      prev && prevPl && (!hasRack || !isUnmountedPlacementInstance(lib, design, prev.placementId))
        ? { ...prev, connector: undefined }
        : { placementId: fallbackId, portRef: '', connector: undefined };
    onChange([...eps, nextEp]);
  };
  return (
    <>
      {eps.map((ep, i) => (
        <div key={i}>
          <EndpointEditor lib={lib} design={design} label={max > 1 || eps.length > 1 ? `${side}${i + 1}` : side} value={ep}
            onChange={(v) => onChange(eps.map((x, j) => (j === i ? v : x)))} />
          {eps.length > 1 && <Button onClick={() => onChange(eps.filter((_, j) => j !== i))}>{`Remove ${side}${i + 1}`}</Button>}
        </div>
      ))}
      {eps.length < max && <Button onClick={add}>{`+ ${side} connector (${eps.length}/${max})`}</Button>}
    </>
  );
}

/** Editor for one run: cable, A and B connectors, route, length, quantity, and checks. */
export function CableEditor({ lib, design, editor, c }: Props) {
  const media = lib.cableMedia.items();
  const mediaOptions = media.some((x) => x.id === c.mediaId)
    ? media.map((x) => ({ value: x.id, label: `${x.name} · ${cableSummary(x)}` }))
    : [{ value: c.mediaId, label: `${c.mediaId} (unknown)` }, ...media.map((x) => ({ value: x.id, label: `${x.name} · ${cableSummary(x)}` }))];
  const set = (patch: Partial<CableRun>) => editor.updateCable(c.id, (x) => ({ ...x, ...patch }));
  const m = lib.cableMedia.get(c.mediaId);
  const fm = m && fiberMap(m);
  const estimate = estimateLengthM(lib, design, c);
  const issues = cableIssues(lib, design, c);
  const hasBoundPort = [...c.from, ...c.to].some((ep) => Boolean(ep.portRef));
  return (
    <>
      <SelectField label="Cable" value={c.mediaId}
        options={mediaOptions}
        onChange={(mediaId) => {
          const nextMedia = lib.cableMedia.get(mediaId);
          const from = nextMedia ? trimEndpointsForEndCount(c.from, nextMedia.ends.a.count) : c.from;
          const to = nextMedia ? trimEndpointsForEndCount(c.to, nextMedia.ends.b.count) : c.to;
          const nextBound = [...from, ...to].some((ep) => Boolean(ep.portRef));
          set({
            mediaId,
            itemId: undefined,
            ...(from !== c.from ? { from } : {}),
            ...(to !== c.to ? { to } : {}),
            ...(nextBound && c.quantity > 1 ? { quantity: 1 } : {}),
          });
        }} />
      {m && (
        <p className="muted">{[
          `A ${describeEnd(m.ends.a)}`,
          `B ${describeEnd(m.ends.b)}`,
          m.mapping,
          ...(isFiber(m.type) && fm
            ? [
                `${fm.links.length}F used`,
                fm.unusedA ? `${fm.unusedA}F unused on A` : '',
                fm.unusedB ? `${fm.unusedB}F unused on B` : '',
              ]
            : []),
        ].filter(Boolean).join(' · ')}</p>
      )}
      <SelectField label="Item (vendor / PN)" value={lib.variants.get(c.itemId)?.itemId === c.mediaId ? c.itemId ?? '' : ''}
        options={[{ value: '', label: 'Decided in BOM' }, ...lib.variants.of(c.mediaId).map((v) => ({ value: v.id, label: v.id.endsWith(GENERIC_SUFFIX) ? 'Generic' : variantLabel(v) || v.id }))]}
        onChange={(itemId) => set({ itemId: itemId || undefined })} />
      <EndList lib={lib} design={design} side="A" end={m?.ends.a} eps={c.from}
        onChange={(from) => set({ from, ...(from.some((e) => e.portRef) && c.quantity > 1 ? { quantity: 1 } : {}) })} />
      <EndList lib={lib} design={design} side="B" end={m?.ends.b} eps={c.to}
        onChange={(to) => set({ to, ...(to.some((e) => e.portRef) && c.quantity > 1 ? { quantity: 1 } : {}) })} />
      <div className="row2">
        <SelectField<CableRoute> label="Route" value={c.route} options={routeOptions} onChange={(route) => set({ route })} />
        <NumberField label="Quantity" value={c.quantity} min={1} max={hasBoundPort ? 1 : undefined}
          disabled={hasBoundPort && c.quantity <= 1}
          onChange={(quantity) => set({ quantity: hasBoundPort ? 1 : Math.max(1, Math.round(quantity)) })} />
      </div>
      <div className="row2">
        <SelectField label="Length" value={c.lengthM === undefined ? 'auto' : 'manual'}
          options={[{ value: 'auto', label: `auto (${estimate ?? '?'} m)` }, { value: 'manual', label: 'manual' }]}
          onChange={(v) => set({ lengthM: v === 'auto' ? undefined : estimate ?? 2 })} />
        <NumberField label="Length m" value={c.lengthM ?? estimate ?? 0} min={0.5} step={0.5}
          disabled={c.lengthM === undefined} onChange={(lengthM) => set({ lengthM })} />
      </div>
      {issues.map((x) => <p key={x} className="warn">{x}</p>)}
    </>
  );
}
