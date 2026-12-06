import { useCallback, useMemo } from 'react';
import type { Library } from '../../domain/library/library';
import { coloNameProblem, coloOverlaps } from '../../domain/layout/colos';
import { newColo } from '../../domain/layout/factory';
import type { LayoutDerived } from '../../domain/layout/derived';
import type { DcMetrics } from '../../domain/layout/metrics';
import { findColo, type Colo, type DcLayout } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import { Button } from '../../ui/button';
import { Section, TextField } from '../../ui/fields';
import { ItemIdField } from '../../ui/item-id-field';
import { ItemSource } from '../../ui/item-source';
import type { LayoutEditor } from './use-layout-editor';
import { isElementSelection, type LayoutSelection } from './selection';
import { RectFields } from './area-forms';
import { BatchNumber, common, isMixed, ValidatedTextField } from './batch-fields';
import { ElementPanel, SelectGroups } from './element-panel';
import { floorWarnings } from '../../domain/layout/floor-plan';
import { TilePanel } from './tile-panel';
import { MemoDcSummaryPanel } from './dc-summary-panel';

interface Props {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  derived?: LayoutDerived;
  coloId?: string;
  editor: LayoutEditor;
  selection?: LayoutSelection;
  onSelect(sel: LayoutSelection | undefined): void;
  onRenameId?(oldId: string, newId: string): void;
}

export interface DcInspectorProps {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  derived?: LayoutDerived;
  metrics?: DcMetrics;
  editor: LayoutEditor;
  selectedColoIds: readonly string[];
  onSelectColos(ids: string[]): void;
  onOpenColo(coloId: string): void;
  onRenameId?(oldId: string, newId: string): void;
}

function SelectionEditor({ lib, designs, layout, derived, colo, editor, selection, onSelect }: Props & { colo: Colo }) {
  if (!selection) return <p className="muted">Click a tile, rack, row header, aisle, tray or facility. Ctrl/Shift-click to select several of one kind (tiles too, to assign racks to all of them).</p>;
  if (selection && isElementSelection(selection)) {
    const facilityLoads = derived?.facilityLoads;
    return (
      <ElementPanel
        key={`${selection.kind}:${selection.ids.join(',')}`}
        lib={lib}
        designs={designs}
        layout={layout}
        colo={colo}
        facilityLoads={facilityLoads}
        editor={editor}
        selection={selection}
        onSelect={onSelect}
      />
    );
  }
  return (
    <TilePanel
      lib={lib}
      designs={designs}
      layout={layout}
      derived={derived}
      editor={editor}
      selection={selection}
      onSelect={onSelect}
    />
  );
}

/** Right-hand inspector at DC overview level: DC name, selected Colo inspector, per-colo summary & DC BOM. */
export function DcInspector({
  lib,
  designs,
  layout,
  derived,
  metrics,
  editor,
  selectedColoIds,
  onSelectColos,
  onOpenColo,
  onRenameId,
}: DcInspectorProps) {
  const selectedSet = useMemo(() => new Set(selectedColoIds), [selectedColoIds]);
  const selectedColos = useMemo(
    () => layout.colos.filter((c) => selectedSet.has(c.id)),
    [layout.colos, selectedSet],
  );
  const geometryWarnings = useMemo(() => {
    const colosOnly = { colos: layout.colos };
    const overlapSet = new Set(coloOverlaps(colosOnly).warnings);
    return floorWarnings(colosOnly).filter((w) => !overlapSet.has(w));
  }, [layout.colos]);
  const handleSelectSingleColo = useCallback(
    (coloId: string) => onSelectColos([coloId]),
    [onSelectColos],
  );
  const oneColo = selectedColos.length === 1 ? selectedColos[0] : undefined;

  return (
    <div className="inspector-inner">
      <ItemSource section="layouts" itemId={layout.id} />
      <Section title="Layout">
        <ItemIdField itemKey="layouts" itemId={layout.id} onRenamed={onRenameId} />
        <TextField label="Name" value={layout.name} onChange={editor.rename} />
      </Section>
      <Section title="Colo">
        {oneColo ? (
          <div key={`colo:${oneColo.id}`}>
            <div className="row2">
              <ValidatedTextField
                label="Colo name"
                value={oneColo.name}
                validate={(v) => coloNameProblem(layout, oneColo.id, v)}
                onChange={(name) => editor.renameColoById(oneColo.id, name)}
              />
              <BatchNumber
                label="Colo power budget kW"
                value={oneColo.powerBudgetKw}
                min={0}
                onChange={(powerBudgetKw) => editor.setColoPowerBudgetById(oneColo.id, powerBudgetKw)}
                onClear={() => editor.setColoPowerBudgetById(oneColo.id, undefined)}
              />
            </div>
            <div className="row2">
              <BatchNumber
                label="X mm"
                value={oneColo.x}
                onChange={(x) => editor.setColoPosition(oneColo.id, { x })}
              />
              <BatchNumber
                label="Y mm"
                value={oneColo.y}
                onChange={(y) => editor.setColoPosition(oneColo.id, { y })}
              />
            </div>
            <div className="row2">
              <BatchNumber
                label="Room width mm"
                value={oneColo.room.widthMm}
                min={1}
                commitOnBlur
                onChange={(widthMm) => editor.setColoRoomById(oneColo.id, { ...oneColo.room, widthMm })}
              />
              <BatchNumber
                label="Room depth mm"
                value={oneColo.room.depthMm}
                min={1}
                commitOnBlur
                onChange={(depthMm) => editor.setColoRoomById(oneColo.id, { ...oneColo.room, depthMm })}
              />
            </div>
            <div className="row3">
              <Button onClick={() => onOpenColo(oneColo.id)}>Open floor plan</Button>
              <Button
                onClick={() => {
                  const ids = editor.duplicateColos([oneColo.id]);
                  if (ids.length) onSelectColos(ids);
                }}
              >
                Duplicate
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  editor.removeColos([oneColo.id]);
                  onSelectColos([]);
                }}
              >
                Delete
              </Button>
            </div>
          </div>
        ) : selectedColos.length > 1 ? (
          <div key={`colos:${selectedColos.map((c) => c.id).join(',')}`} className="card">
            <strong>{`${selectedColos.length} colos — changes apply to all`}</strong>
            <BatchNumber
              label="Colo power budget kW"
              value={common(selectedColos, 'powerBudgetKw')}
              mixed={isMixed(selectedColos, 'powerBudgetKw')}
              min={0}
              onChange={(powerBudgetKw) =>
                editor.setColosPowerBudget(
                  selectedColos.map((c) => c.id),
                  powerBudgetKw,
                )
              }
              onClear={() =>
                editor.setColosPowerBudget(
                  selectedColos.map((c) => c.id),
                  undefined,
                )
              }
            />
            <div className="row2">
              <Button
                onClick={() => {
                  const ids = editor.duplicateColos(selectedColos.map((c) => c.id));
                  if (ids.length) onSelectColos(ids);
                }}
              >
                Duplicate
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  editor.removeColos(selectedColos.map((c) => c.id));
                  onSelectColos([]);
                }}
              >
                Delete
              </Button>
            </div>
          </div>
        ) : (
          <p className="muted">
            Click a colo on the DC plan (or in the table below) to edit its name, power budget and position; double-click a colo to open its floor plan.
          </p>
        )}
      </Section>
      {geometryWarnings.map((w, idx) => (
        <p key={`${idx}:${w}`} className="warn">{w}</p>
      ))}
      <MemoDcSummaryPanel
        lib={lib}
        designs={designs}
        layout={layout}
        derived={derived}
        metrics={metrics ?? derived?.metrics}
        editor={editor}
        selectedColoIds={selectedColoIds}
        onSelectColo={handleSelectSingleColo}
        onOpenColo={onOpenColo}
      />
    </div>
  );
}

export function LayoutInspector(props: Props) {
  const { lib, designs, layout, derived, coloId, editor, onRenameId } = props;
  const fallbackColo = useMemo(() => newColo(), []);
  const colo = findColo(layout, coloId) ?? fallbackColo;
  const warnings = useMemo(() => floorWarnings(colo), [colo]);
  return (
    <div className="inspector-inner">
      <ItemSource section="layouts" itemId={layout.id} />
      <Section title="Layout">
        <ItemIdField itemKey="layouts" itemId={layout.id} onRenamed={onRenameId} />
        <TextField label="Name" value={layout.name} onChange={editor.rename} />
      </Section>
      <Section title="Colo">
        <div key={`colo:${colo.id}`}>
          <div className="row2">
            <ValidatedTextField
              label="Colo name"
              value={colo.name}
              validate={(v) => coloNameProblem(layout, colo.id, v)}
              onChange={editor.renameColo}
            />
            <BatchNumber
              label="Colo power budget kW"
              value={colo.powerBudgetKw}
              min={0}
              onChange={(powerBudgetKw) => editor.setColoPowerBudget(powerBudgetKw)}
              onClear={() => editor.setColoPowerBudget(undefined)}
            />
          </div>
          <div className="row2">
            <BatchNumber label="Room width mm" value={colo.room.widthMm} min={1} commitOnBlur onChange={(widthMm) => editor.setRoom({ ...colo.room, widthMm })} />
            <BatchNumber label="Room depth mm" value={colo.room.depthMm} min={1} commitOnBlur onChange={(depthMm) => editor.setRoom({ ...colo.room, depthMm })} />
          </div>
        </div>
      </Section>
      <Section title="Rack area">
        <RectFields rect={colo.whitespace} onChange={(p) => editor.setWhitespace({ ...colo.whitespace, ...p })} />
        <p className="muted">Rows and aisles pack west to east inside it; drag them sideways to reorder.</p>
      </Section>
      {warnings.map((w, idx) => <p key={`${idx}:${w}`} className="warn">{w}</p>)}
      <Section title="Selection">
        <SelectGroups colo={colo} onSelect={props.onSelect} />
        <SelectionEditor {...props} colo={colo} />
      </Section>
      <MemoDcSummaryPanel lib={lib} designs={designs} layout={layout} derived={derived} editor={editor} />
    </div>
  );
}
