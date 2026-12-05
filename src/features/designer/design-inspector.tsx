import type { Library } from '../../domain/library/library';
import type { RackDesign } from '../../domain/design/types';
import { Button } from '../../ui/button';
import { Tabs } from '../../ui/tabs';
import { Section, SelectField, TextField } from '../../ui/fields';
import { ItemIdField } from '../../ui/item-id-field';
import { ItemSource } from '../../ui/item-source';
import { ABBR_MAX, abbrProblem } from '../../domain/design/abbr';
import { isUnmountedPlacement } from '../../domain/design/placement';
import type { DesignEditor } from './use-design-editor';
import { orderedRackTemplatesForNewDesign } from './new-design-form';
import { PlacementPanel } from './placement-panel';
import { CablesPanel } from './cables-panel';
import { RackSummaryPanel } from './rack-summary-panel';

export type InspectorTab = 'placement' | 'cables' | 'summary';

interface Props {
  lib: Library;
  design: RackDesign;
  editor: DesignEditor;
  placementId?: string;
  onSelectPlacement(id: string | undefined): void;
  tab: InspectorTab;
  onTabChange(tab: InspectorTab): void;
  cableId?: string;
  onSelectCable(id: string | undefined): void;
  onError(message: string | undefined): void;
  onRenameId?(oldId: string, newId: string): void;
}

export function DesignInspector({ lib, design, editor, placementId, onSelectPlacement, tab, onTabChange, cableId, onSelectCable, onError, onRenameId }: Props) {
  const placement = design.placements.find((p) => p.id === placementId);
  const unmounted = design.placements.filter((p) => isUnmountedPlacement(lib, design, p));
  const racks = orderedRackTemplatesForNewDesign(lib.racks.items());
  const currentRack = lib.racks.get(design.templateId);
  const templateOptions = [
    ...(!currentRack
      ? [{ value: design.templateId, label: design.templateId ? `${design.templateId} (missing)` : '— Select rack template —' }]
      : []),
    ...racks.map((r) => ({ value: r.id, label: r.name })),
  ];
  return (
    <div className="inspector-inner">
      <ItemSource section="racks" itemId={design.id} />
      <ItemIdField itemKey="rackDesigns" itemId={design.id} onRenamed={onRenameId} />
      <div className="row2">
        <TextField label="Name" value={design.name} onChange={editor.rename} />
        <TextField label={`Abbreviation (≤ ${ABBR_MAX})`} value={design.abbr} onChange={editor.setAbbr} />
      </div>
      {abbrProblem(design.abbr) && <p className="error">{abbrProblem(design.abbr)}</p>}
      <SelectField
        label="Rack template"
        value={design.templateId}
        options={templateOptions}
        onChange={(id) => editor.setTemplate?.(id)}
      />
      {!currentRack && (
        <p className="error">{`Unknown rack template "${design.templateId}" — select a rack template above.`}</p>
      )}
      <Tabs<InspectorTab>
        tabs={[{ id: 'summary', label: 'BOM & metrics' }, { id: 'placement', label: 'Device' }, { id: 'cables', label: `Cables (${design.cables.length})` }]}
        value={tab}
        onChange={onTabChange}
      />
      {tab === 'summary' && <RackSummaryPanel lib={lib} design={design} onPick={editor.pickBomItem} onSiAdjustable={editor.setSiAdjustable} />}
      {tab === 'placement' && (placement ? (
        <>
          {unmounted.length > 0 && (
            <button type="button" className="link" onClick={() => onSelectPlacement(undefined)}>
              {`← Unmounted devices (${unmounted.length})`}
            </button>
          )}
          <PlacementPanel key={placement.id} lib={lib} design={design} placement={placement} templateId={design.templateId} editor={editor}
            onRemoved={() => onSelectPlacement(undefined)} onError={onError} />
        </>
      ) : (
        <>
          <p className="muted">Select a device on the rack.</p>
          {unmounted.length > 0 && (
            <Section title="Unmounted devices">
              {unmounted.map((p) => (
                <Button key={p.id} onClick={() => {
                  if (cableId !== undefined) onSelectCable(undefined);
                  onSelectPlacement(p.id);
                }}>
                  {`${p.label} · ${lib.devices.get(p.deviceId)?.name ?? p.deviceId} ⚠`}
                </Button>
              ))}
            </Section>
          )}
        </>
      ))}
      {tab === 'cables' && (
        <CablesPanel lib={lib} design={design} editor={editor} selectedId={cableId}
          onSelect={(id) => {
            if (id && placementId !== undefined) onSelectPlacement(undefined);
            onSelectCable(id);
          }}
          startPlacementId={placementId} />
      )}
    </div>
  );
}
