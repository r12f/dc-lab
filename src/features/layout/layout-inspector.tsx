import { useMemo } from 'react';
import type { Library } from '../../domain/library/library';
import { newColo } from '../../domain/layout/factory';
import { findColo, type Colo, type DcLayout } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import { Section, TextField } from '../../ui/fields';
import type { LayoutEditor } from './use-layout-editor';
import { isElementSelection, type LayoutSelection } from './selection';
import { RectFields } from './area-forms';
import { BatchNumber } from './batch-fields';
import { ElementPanel, SelectGroups } from './element-panel';
import { floorWarnings } from '../../domain/layout/floor-plan';
import { TilePanel } from './tile-panel';
import { MemoDcSummaryPanel } from './dc-summary-panel';

interface Props {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  coloId?: string;
  editor: LayoutEditor;
  selection?: LayoutSelection;
  onSelect(sel: LayoutSelection | undefined): void;
}

function SelectionEditor({ lib, designs, layout, colo, editor, selection, onSelect }: Props & { colo: Colo }) {
  if (!selection) return <p className="muted">Click a tile, rack, row header, aisle, tray or facility. Ctrl/Shift-click to select several of one kind (tiles too, to assign racks to all of them).</p>;
  if (isElementSelection(selection)) {
    return (
      <ElementPanel
        key={`${selection.kind}:${selection.ids.join(',')}`}
        lib={lib}
        designs={designs}
        layout={layout}
        colo={colo}
        editor={editor}
        selection={selection}
        onSelect={onSelect}
      />
    );
  }
  return <TilePanel lib={lib} designs={designs} layout={layout} editor={editor} selection={selection} onSelect={onSelect} />;
}

export function LayoutInspector(props: Props) {
  const { lib, designs, layout, coloId, editor } = props;
  const colo = findColo(layout, coloId) ?? newColo();
  const warnings = useMemo(() => floorWarnings(colo), [colo]);
  return (
    <div className="inspector-inner">
      <Section title="Layout">
        <TextField label="Name" value={layout.name} onChange={editor.rename} />
      </Section>
      <Section title="Colo">
        <div className="row2">
          <TextField label="Colo name" value={colo.name} onChange={editor.renameColo} />
          <BatchNumber
            label="Colo power budget kW"
            value={colo.powerBudgetKw}
            min={0}
            onChange={(powerBudgetKw) => editor.setColoPowerBudget(powerBudgetKw)}
            onClear={() => editor.setColoPowerBudget(undefined)}
          />
        </div>
        <div className="row2">
          <BatchNumber label="Room width mm" value={colo.room.widthMm} min={1} onChange={(widthMm) => editor.setRoom({ ...colo.room, widthMm })} />
          <BatchNumber label="Room depth mm" value={colo.room.depthMm} min={1} onChange={(depthMm) => editor.setRoom({ ...colo.room, depthMm })} />
        </div>
      </Section>
      <Section title="Rack area">
        <RectFields rect={colo.whitespace} onChange={(p) => editor.setWhitespace({ ...colo.whitespace, ...p })} />
        <p className="muted">Rows and aisles pack west to east inside it; drag them sideways to reorder.</p>
      </Section>
      {warnings.map((w) => <p key={w} className="warn">{w}</p>)}
      <Section title="Selection">
        <SelectGroups colo={colo} onSelect={props.onSelect} />
        <SelectionEditor {...props} colo={colo} />
      </Section>
      <MemoDcSummaryPanel lib={lib} designs={designs} layout={layout} editor={editor} />
    </div>
  );
}
