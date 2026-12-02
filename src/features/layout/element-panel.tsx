import { memo } from 'react';
import { findColo, type Colo, type DcLayout } from '../../domain/layout/types';
import { newColo } from '../../domain/layout/factory';
import type { FacilityLoads } from '../../domain/layout/facility-load';
import { Button } from '../../ui/button';
import type { LayoutEditor } from './use-layout-editor';
import type { ElementKind, ElementSelection, LayoutSelection } from './selection';
import { RowForm } from './row-form';
import { AisleForm, FacilityForm, TrayForm } from './area-forms';
import { AisleHeatSummary, FacilityLinksForm, RowFeedsSummary } from './feeds-form';
import type { Library } from '../../domain/library/library';
import type { DesignLookup } from '../../domain/layout/tiles';
import { DoorForm } from './door-form';

const NAMES: Record<ElementKind, [string, string]> = {
  row: ['row', 'rows'], aisle: ['aisle', 'aisles'], tray: ['tray', 'trays'], facility: ['facility', 'facilities'], door: ['door', 'doors'],
};

/** "Select all" shortcuts over the active colo, e.g. all cold aisles. */
function groupsOf(colo: Colo): { label: string; sel: ElementSelection }[] {
  const g = (label: string, kind: ElementKind, ids: string[]) => ({ label: `${label} (${ids.length})`, sel: { kind, ids } });
  return [
    g('All rows', 'row', colo.rows.map((r) => r.id)),
    g('Cold aisles', 'aisle', colo.aisles.filter((a) => a.kind === 'cold' && !a.cross).map((a) => a.id)),
    g('Hot aisles', 'aisle', colo.aisles.filter((a) => a.kind === 'hot' && !a.cross).map((a) => a.id)),
    g('Cross aisles', 'aisle', colo.aisles.filter((a) => a.cross).map((a) => a.id)),
    g('All trays', 'tray', colo.trays.map((t) => t.id)),
    g('Facilities', 'facility', colo.facilities.map((f) => f.id)),
    g('Doors', 'door', colo.doors.map((d) => d.id)),
  ].filter((x) => x.sel.ids.length > 0);
}

export const SelectGroups = memo(function SelectGroups({
  colo,
  layout,
  onSelect,
}: {
  colo?: Colo;
  layout?: DcLayout;
  onSelect(sel: LayoutSelection): void;
}) {
  const target = colo ?? (layout && findColo(layout)) ?? newColo();
  const groups = groupsOf(target);
  if (!groups.length) return null;
  return (
    <div className="toolbar-group">
      {groups.map((x) => <Button key={x.label} onClick={() => onSelect(x.sel)}>{x.label}</Button>)}
    </div>
  );
});

/** Editor for one or more selected elements of one kind; edits apply to all of them. */
export function ElementPanel({ lib, designs, layout, colo: coloProp, facilityLoads, editor, selection, onSelect }: {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  colo?: Colo;
  facilityLoads?: FacilityLoads;
  editor: LayoutEditor;
  selection: ElementSelection;
  onSelect(sel: LayoutSelection | undefined): void;
}) {
  const colo = coloProp ?? findColo(layout) ?? newColo();
  const { kind, ids } = selection;
  const pick = <T extends { id: string }>(xs: T[]) => xs.filter((x) => ids.includes(x.id));
  const n = ids.length;
  const list = ({ row: 'rows', aisle: 'aisles', tray: 'trays', facility: 'facilities', door: 'doors' } as const)[kind];
  return (
    <div className="card">
      <strong>{n === 1 ? `1 ${NAMES[kind][0]}` : `${n} ${NAMES[kind][1]} — changes apply to all`}</strong>
      {kind === 'row' && <RowForm rows={pick(colo.rows)} colo={colo} editor={editor} />}
      {kind === 'aisle' && <AisleForm aisles={pick(colo.aisles)} editor={editor} />}
      {kind === 'tray' && <TrayForm trays={pick(colo.trays)} colo={colo} editor={editor} />}
      {kind === 'facility' && <FacilityForm lib={lib} facilities={pick(colo.facilities)} colo={colo} editor={editor} />}
      {kind === 'door' && <DoorForm doors={pick(colo.doors)} colo={colo} editor={editor} />}
      {kind === 'facility' && n === 1 && pick(colo.facilities)[0]?.kind !== 'other' && (
        <FacilityLinksForm
          lib={lib}
          designs={designs}
          layout={layout}
          colo={colo}
          facilityLoads={facilityLoads}
          facility={pick(colo.facilities)[0]}
          editor={editor}
        />
      )}
      {kind === 'row' && n === 1 && (
        <RowFeedsSummary
          lib={lib}
          designs={designs}
          layout={layout}
          colo={colo}
          facilityLoads={facilityLoads}
          row={pick(colo.rows)[0]}
        />
      )}
      {kind === 'aisle' && n === 1 && (
        <AisleHeatSummary
          lib={lib}
          designs={designs}
          layout={layout}
          colo={colo}
          facilityLoads={facilityLoads}
          aisleId={ids[0]}
        />
      )}
      <div className="row2">
        <Button onClick={() => onSelect({ kind, ids: editor.duplicate(kind, ids) })}>Duplicate</Button>
        <Button variant="danger" onClick={() => { editor.removeElements(list, ids); onSelect(undefined); }}>Delete</Button>
      </div>
    </div>
  );
}
