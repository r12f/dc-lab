import { useEffect, useState } from 'react';
import { useAppStore } from '../../state/store';
import { reservedRackDesignIds } from '../../state/use-catalog-editor';
import { useLibrary } from '../../state/use-library';
import { newDesign } from '../../domain/design/factory';
import { slugify, uniqueId } from '../../domain/ids';
import { computeRackMetrics } from '../../domain/design/metrics';
import { formatPower } from '../../domain/units';
import { ModuleLayout } from '../../ui/module-layout';
import { Sidebar } from '../../ui/sidebar';
import { CanvasFrame, EmptyCanvas } from '../../ui/canvas-frame';
import { Button } from '../../ui/button';
import { UndoButton } from '../../ui/undo-button';
import { NewDesignForm } from './new-design-form';
import { DevicePalette } from './device-palette';
import { RackElevation } from './rack-elevation';
import { CablingView } from './cabling-view';
import { CableTypeMenu, DeviceFilterMenu, FaceMenu } from './device-filter-menu';
import type { ViewFilter } from '../../domain/design/device-filter';
import type { PortFace } from '../../domain/device/types';

const NO_FILTER: ViewFilter = { hiddenDevices: new Set(), hiddenCables: new Set() };
const BOTH_FACES: PortFace[] = ['front', 'rear'];
import { DesignInspector, type InspectorTab } from './design-inspector';
import { useDesignEditor } from './use-design-editor';
import { designIssues } from '../../domain/design/issues';
import { isUnmountedPlacement } from '../../domain/design/placement';

function isEditableTarget(el: EventTarget | null | undefined): boolean {
  if (!el || typeof el !== 'object') return false;
  const h = el as HTMLElement;
  return Boolean(
    h.isContentEditable ||
      (typeof h.tagName === 'string' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(h.tagName.toUpperCase())) ||
      h.closest?.('input, textarea, select, [contenteditable="true"]'),
  );
}

export function DesignerModule() {
  const lib = useLibrary();
  const designs = useAppStore((s) => s.project.rackDesigns);
  const projectEpoch = useAppStore((s) => s.projectEpoch);
  const selectedId = useAppStore((s) => s.selected.designer);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const remove = useAppStore((s) => s.remove);
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<'elevation' | 'cabling'>('elevation');
  const [tab, setTab] = useState<InspectorTab>('summary');
  // Device / cable-type filter per design, faces shown (session only).
  const [filterBy, setFilterBy] = useState<Record<string, ViewFilter>>({});
  const [faces, setFaces] = useState<PortFace[]>(BOTH_FACES);
  const [showInfo, setShowInfo] = useState(true);

  const designSessionKey = `${projectEpoch}:${selectedId ?? ''}`;
  const [scoped, setScoped] = useState<{
    key: string;
    placementId?: string;
    cableId?: string;
    message?: string;
  }>({ key: designSessionKey });
  const active = scoped.key === designSessionKey ? scoped : { key: designSessionKey };
  const placementId = active.placementId;
  const cableId = active.cableId;
  const message = active.message;

  const design = designs.find((d) => d.id === selectedId);
  const filterKey = design ? `${projectEpoch}:${design.id}` : '';
  const filter = (design && Object.hasOwn(filterBy, filterKey) ? filterBy[filterKey] : undefined) || NO_FILTER;
  const editor = useDesignEditor(lib, design);
  const issueCount = design ? designIssues(lib, design).count : 0;

  const create = (name: string, templateId: string, abbr: string) => {
    const taken = reservedRackDesignIds(useAppStore.getState().project, designs.map((x) => x.id));
    const d = newDesign(uniqueId(slugify(name), taken), name, templateId, abbr);
    upsert('rackDesigns', d);
    select('designer', d.id);
    setCreating(false);
  };
  const duplicate = (id: string) => {
    const project = useAppStore.getState().project;
    const src = project.rackDesigns.find((d) => d.id === id) ?? designs.find((d) => d.id === id);
    if (!src) return;
    const taken = reservedRackDesignIds(project, designs.map((x) => x.id));
    const copy = { ...structuredClone(src), id: uniqueId(slugify(`${src.id}-copy`), taken), name: `${src.name} (copy)` };
    upsert('rackDesigns', copy);
    select('designer', copy.id);
  };
  const report = (error?: string) =>
    setScoped((cur) => ({
      ...(cur.key === designSessionKey ? cur : { key: designSessionKey }),
      message: error,
    }));
  const selectPlacement = (id: string | undefined) =>
    setScoped((cur) => ({
      ...(cur.key === designSessionKey ? cur : { key: designSessionKey }),
      placementId: id,
      ...(id ? { cableId: undefined } : {}),
    }));
  const selectCable = (id: string | undefined, openCablesTab = false) => {
    setScoped((cur) => ({
      ...(cur.key === designSessionKey ? cur : { key: designSessionKey }),
      cableId: id,
      ...(id ? { placementId: undefined } : {}),
    }));
    if (id && openCablesTab) setTab('cables');
  };
  const setFilter = (f: ViewFilter) => { if (design) setFilterBy((m) => ({ ...m, [filterKey]: f })); };
  const handleRenameDesignId = (oldId: string, newId: string) => {
    const oldKey = `${projectEpoch}:${oldId}`;
    const newKey = `${projectEpoch}:${newId}`;
    setScoped((cur) => (cur.key === oldKey ? { ...cur, key: newKey } : cur));
    setFilterBy((m) => {
      if (!Object.hasOwn(m, oldKey)) return m;
      const { [oldKey]: prev, ...rest } = m;
      return { ...rest, [newKey]: prev };
    });
  };
  const selectedPlacement = design?.placements.find((p) => p.id === placementId);
  const elevationPlacement = view === 'elevation' ? selectedPlacement : undefined;
  const selectedCable = design?.cables.find((c) => c.id === cableId);
  const duplicateSelected = () => {
    if (!elevationPlacement) return;
    const r = editor.duplicatePlacement(elevationPlacement.id);
    report(r.error);
    if (r.id) selectPlacement(r.id);
  };
  const deleteSelected = () => {
    if (!elevationPlacement) return;
    editor.removePlacement(elevationPlacement.id);
    selectPlacement(undefined);
  };
  const deleteSelectedCable = () => {
    if (!selectedCable) return;
    editor.removeCable(selectedCable.id);
    selectCable(undefined);
  };
  // Delete / Backspace removes the selected cable run or (in Elevation view) the selected device;
  // Ctrl+D duplicates the selected device in Elevation view (ignored while typing in a field).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const dup = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd';
      const del = !e.ctrlKey && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace');
      if (!dup && !del) return;
      if (isEditableTarget(e.target) || isEditableTarget(typeof document !== 'undefined' ? document.activeElement : null)) {
        return;
      }
      if (dup) {
        if (!elevationPlacement) return;
        e.preventDefault();
        duplicateSelected();
        return;
      }
      if (selectedCable) {
        e.preventDefault();
        deleteSelectedCable();
      } else if (elevationPlacement) {
        e.preventDefault();
        deleteSelected();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const items = designs.map((d) => ({
    id: d.id,
    name: d.name.trim() || d.id,
    path: [lib.racks.get(d.templateId)?.name ?? (d.templateId ? `${d.templateId} (missing)` : 'Missing rack template')],
    keywords: d.placements.map((p) => `${p.label} ${lib.devices.get(p.deviceId)?.name ?? p.deviceId}`).join(' '),
    badge: `${d.abbr} · ${formatPower(computeRackMetrics(lib, d).typicalW)}`,
  }));

  return (
    <ModuleLayout
      module="designer"
      sidebar={
        <Sidebar
          title="Rack designs"
          items={items}
          filterable
          selectedId={selectedId}
          onSelect={(id) => { select('designer', id); setScoped({ key: `${projectEpoch}:${id}` }); }}
          onNew={() => setCreating(true)}
          onDuplicate={duplicate}
          onDelete={(id) => {
            remove('rackDesigns', id);
            select('designer', undefined);
            const dropKey = `${projectEpoch}:${id}`;
            setFilterBy((m) => {
              if (!Object.hasOwn(m, dropKey)) return m;
              const { [dropKey]: _drop, ...rest } = m;
              void _drop;
              return rest;
            });
          }}
          emptyText="Create a rack design from a template."
          header={creating && <NewDesignForm lib={lib} onCreate={create} onCancel={() => setCreating(false)} />}
          lower={design && <DevicePalette lib={lib} rack={lib.racks.get(design.templateId)} onAdd={(id) => {
            const r = editor.addDevice(id);
            report(r.error);
            if (r.id && (view === 'elevation' || tab === 'placement')) selectPlacement(r.id);
          }} />}
        />
      }
      canvas={
        design ? (
          <CanvasFrame
            title={design.name.trim() || design.id}
            exportName={`${design.id}-${view}`}
            viewControls={(
              <>
                <FaceMenu faces={faces} onChange={setFaces} showInfo={view === 'elevation' ? showInfo : undefined} onShowInfo={view === 'elevation' ? setShowInfo : undefined} />
                <DeviceFilterMenu lib={lib} design={design} filter={filter} onChange={setFilter} />
                <CableTypeMenu lib={lib} design={design} filter={filter} onChange={setFilter} />
              </>
            )}
            toolbar={
              <>
                {message && <span className="toolbar-msg">{message}</span>}
                {issueCount > 0 && <span className="toolbar-msg error" title="Marked in red on the rack">{`⚠ ${issueCount} problem${issueCount > 1 ? 's' : ''}`}</span>}
                <span className="toolbar-cluster">
                  <Button variant={view === 'elevation' ? 'primary' : 'default'} onClick={() => setView('elevation')}>Elevation</Button>
                  <Button variant={view === 'cabling' ? 'primary' : 'default'} onClick={() => setView('cabling')}>Cabling</Button>
                </span>
                <span className="toolbar-cluster">
                  <Button disabled={!elevationPlacement} onClick={duplicateSelected}
                    aria-label="Duplicate device"
                    title={elevationPlacement ? `Duplicate ${elevationPlacement.label} (Ctrl+D)` : view === 'cabling' ? 'Select a device in Elevation to duplicate it' : 'Select a device to duplicate it'}>⧉</Button>
                  <Button variant="danger" disabled={!elevationPlacement} onClick={deleteSelected}
                    aria-label="Delete device"
                    title={elevationPlacement ? `Delete ${elevationPlacement.label} (Del)` : view === 'cabling' ? 'Select a device in Elevation to delete it' : 'Select a device to delete it'}>✕</Button>
                  <UndoButton />
                </span>
              </>
            }
          >
            {(ref) => view === 'cabling' ? (
              <CablingView ref={ref} lib={lib} design={design} editor={editor} selectedCableId={cableId} filter={filter} faces={faces}
                onSelectCable={(id) => selectCable(id, true)} />
            ) : (
              <RackElevation
                ref={ref}
                lib={lib}
                design={design}
                selectedId={placementId}
                onSelect={(id) => {
                  selectPlacement(id);
                  if (id) {
                    const picked = design.placements.find((x) => x.id === id);
                    if (picked && isUnmountedPlacement(lib, design, picked)) setTab('placement');
                  }
                }}
                selectedCableId={cableId}
                onSelectCable={(id) => selectCable(id, true)}
                onDropDevice={(deviceId, mount) => {
                  const r = editor.addDevice(deviceId, mount);
                  report(r.error);
                  if (r.id) selectPlacement(r.id);
                }}
                onMove={(id, mount) => report(editor.moveTo(id, mount))}
                filter={filter}
                faces={faces}
                showInfo={showInfo}
              />
            )}
          </CanvasFrame>
        ) : (
          <EmptyCanvas text="Select or create a rack design." />
        )
      }
      inspector={
        design && (
          <DesignInspector lib={lib} design={design} editor={editor} placementId={placementId}
            onSelectPlacement={selectPlacement} tab={tab} onTabChange={setTab}
            cableId={cableId} onSelectCable={(id) => selectCable(id)} onError={report}
            onRenameId={handleRenameDesignId} />
        )
      }
    />
  );
}
