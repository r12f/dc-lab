import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { newDesign } from '../domain/design/factory';
import { newDevice } from '../domain/device/factory';
import { genericVariantId, ITEM_SCHEMA, type ItemVariant } from '../domain/items/types';
import { newLayout } from '../domain/layout/factory';
import { newCable, newOptic } from '../domain/optics/factory';
import {
  applyFolderWrites,
  loadProjectFolder,
  newProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_SCHEMA,
  SECTION_SCHEMAS,
  serializeFolderItem,
  type ProjectFolder,
} from '../domain/project/folder';
import type { Project } from '../domain/project/types';
import { newPropertyDef } from '../domain/properties/properties';
import { newRack } from '../domain/rack/types';
import { topoHardware } from '../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../domain/topo/sample';
import { parseVirtual, type Topology } from '../domain/topo/virtual';
import { stringifyYamlData } from '../domain/yaml';
import { DesignInspector } from '../features/designer/design-inspector';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { DeviceInspector } from '../features/devices/device-inspector';
import { DevicesModule } from '../features/devices/devices-module';
import { toItemKey } from '../features/items/item-key';
import { ItemTabs } from '../features/items/item-tabs';
import { DcInspector, LayoutInspector } from '../features/layout/layout-inspector';
import type { LayoutEditor } from '../features/layout/use-layout-editor';
import { CableInspector } from '../features/optics/cable-inspector';
import { toKey } from '../features/optics/catalog-ref';
import { OpticInspector } from '../features/optics/optic-inspector';
import { OpticsModule } from '../features/optics/optics-module';
import { RackInspector } from '../features/racks/rack-inspector';
import { RacksModule } from '../features/racks/racks-module';
import { TopoInspector } from '../features/topo/topo-inspector';
import type { FileRef, FolderRef } from '../io/file-gateway';
import { selectItemSource } from '../state/file-slice';
import { useAppStore } from '../state/store';
import { library } from '../test/builders';
import { createRawDirectory, loadExampleFolder } from '../test/examples';

function jsonText(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

const noopVariantCommands = {
  save: () => {},
  add: () => '',
  duplicate: () => '',
  canDuplicate: () => false,
  del: () => {},
  canDelete: () => false,
  isReadOnly: () => false,
};

const noopDesignEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

const noopLayoutEditor = {
  rename: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  duplicateColos: () => [],
  removeColos: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
} as unknown as LayoutEditor;

interface StoreSnapshot {
  project: Project;
  file: FileRef | undefined;
  folder: ProjectFolder | undefined;
  savedProject: unknown;
  selected: ReturnType<typeof useAppStore.getState>['selected'];
}

function captureSnapshot(): StoreSnapshot {
  const s = useAppStore.getInitialState();
  return {
    project: s.project,
    file: s.file,
    folder: s.folder,
    savedProject: s.savedProject,
    selected: structuredClone(s.selected),
  };
}

function applySnapshot(patch: Partial<StoreSnapshot>): void {
  const initial = useAppStore.getInitialState();
  Object.assign(initial, patch);
  useAppStore.setState(patch);
}

const baselineSnapshot = captureSnapshot();

afterEach(() => {
  applySnapshot({
    project: baselineSnapshot.project,
    file: baselineSnapshot.file,
    folder: baselineSnapshot.folder,
    savedProject: baselineSnapshot.savedProject,
    selected: structuredClone(baselineSnapshot.selected),
  });
});

function extractSourceLines(html: string): string[] {
  return [...html.matchAll(/<p class="muted item-source">([^<]+)<\/p>/g)].map((m) => m[1]!);
}

describe('Inspector item Source: lines across inspectors and modules', () => {
  it('renders loaded files, new-item targets, Built-in items, and unbound Not saved yet states across all 8 inspectors', async () => {
    const devLoaded = { ...newDevice('sw-loaded'), name: 'Loaded Leaf Switch' };
    const devNew = { ...newDevice('sw-new'), name: 'Unsaved Spine Switch' };
    const rackLoaded = { ...newRack('rk-loaded'), name: 'Loaded 48U Frame' };
    const rackNew = { ...newRack('rk-new'), name: 'Unsaved 42U Frame' };
    const opticLoaded = { ...newOptic('opt-loaded', 'module'), name: 'Loaded 800G DR8' };
    const opticNew = { ...newOptic('opt-new', 'module'), name: 'Unsaved 400G FR4' };
    const cableLoaded = { ...newCable('cbl-loaded'), name: 'Loaded SMF Trunk' };
    const cableNew = { ...newCable('cbl-new'), name: 'Unsaved DAC' };
    const designLoaded = newDesign('dsn-loaded', 'Loaded Compute Rack', rackLoaded.id, 'CMP');
    const designNew = newDesign('dsn-new', 'Unsaved Leaf Rack', rackLoaded.id, 'LF');
    const layoutLoaded = newLayout('lay-loaded', 'Loaded Campus');
    const layoutNew = newLayout('lay-new', 'Unsaved Hall');
    const topoLoaded: Topology = { id: 'topo-loaded', source: SAMPLE_TOPOLOGY };
    const topoNew: Topology = { id: 'topo-new', source: SAMPLE_TOPOLOGY };
    const skuLoaded: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'sku-loaded',
      name: 'Acme SW-100',
      target: 'device',
      itemId: devLoaded.id,
      vendor: 'Acme',
      model: 'SW-100',
      properties: {},
    };
    const skuNew: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'sku-new',
      name: 'Acme SW-200',
      target: 'device',
      itemId: devLoaded.id,
      vendor: 'Acme',
      model: 'SW-200',
      properties: {},
    };

    const { id: _dId, ...designLoadedBody } = serializeFolderItem('racks', designLoaded);
    const { id: _lId, ...layoutLoadedBody } = serializeFolderItem('layouts', layoutLoaded);
    void _dId;
    void _lId;

    const loaded = await loadProjectFolder(
      createRawDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Campus Folder',
          devices: [
            { schema: SECTION_SCHEMAS.devices, path: 'devices/default.json' },
            { schema: SECTION_SCHEMAS.devices, path: 'devices/*.json' },
          ],
          rack_frames: [{ schema: SECTION_SCHEMAS.rack_frames, path: 'rack_frames/*.json' }],
          optics: [{ schema: SECTION_SCHEMAS.optics, path: 'optics/**/tr-*.json' }],
          cables: [
            { schema: SECTION_SCHEMAS.cables, path: 'cables/default.json' },
            { schema: SECTION_SCHEMAS.cables, path: 'cables/*.json' },
          ],
          racks: [{ schema: SECTION_SCHEMAS.racks, path: 'racks/*.yaml' }],
          items: [
            { schema: SECTION_SCHEMAS.items, path: 'items/default.json' },
            { schema: SECTION_SCHEMAS.items, path: 'items/*.json' },
          ],
          layouts: [{ schema: SECTION_SCHEMAS.layouts, path: 'layouts/*.yaml' }],
          topologies: [{ schema: SECTION_SCHEMAS.topologies, path: 'topologies/*.yaml' }],
        }),
        'devices/default.json': jsonText([]),
        'devices/1.json': jsonText(serializeFolderItem('devices', devLoaded)),
        'rack_frames/2.json': jsonText(serializeFolderItem('rack_frames', rackLoaded)),
        'rack_frames/10.json': jsonText([]),
        'optics/dc1/tr-osfp.json': jsonText(serializeFolderItem('optics', opticLoaded)),
        'cables/trunks.json': jsonText([serializeFolderItem('cables', cableLoaded)]),
        'racks/dsn-loaded.yaml': stringifyYamlData(designLoadedBody),
        'items/vendors.json': jsonText([serializeFolderItem('items', skuLoaded)]),
        'layouts/lay-loaded.yaml': stringifyYamlData(layoutLoadedBody),
        'topologies/topo-loaded.yaml': topoLoaded.source,
      }),
    );
    expect(loaded.problems).toEqual([]);

    const projectWithNew: Project = {
      ...loaded.project,
      devices: [...loaded.project.devices, devNew],
      racks: [...loaded.project.racks, rackNew],
      optics: [...loaded.project.optics, opticNew],
      cableMedia: [...loaded.project.cableMedia, cableNew],
      rackDesigns: [...loaded.project.rackDesigns, designNew],
      variants: [...loaded.project.variants, skuNew],
      layouts: [...loaded.project.layouts, layoutNew],
      topologies: [...loaded.project.topologies, topoNew],
    };

    const folderRef: FolderRef = { kind: 'directory', name: 'campus-folder' };
    applySnapshot({ project: projectWithNew, file: folderRef, folder: loaded.folder, savedProject: loaded.project });

    const lib = library(projectWithNew);
    const virtual = parseVirtual(SAMPLE_TOPOLOGY);
    const hw = topoHardware(lib, virtual);
    const builtinRack = BUILTIN_CATALOG.racks[0]!;
    const builtinOptic = BUILTIN_CATALOG.optics[0]!;
    const builtinCable = BUILTIN_CATALOG.cableMedia[0]!;

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DeviceInspector
            lib={lib}
            device={lib.devices.get(devLoaded.id)!}
            onChange={() => {}}
            onProfileChange={() => {}}
            selectedPorts={new Set()}
            onSelectPorts={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: devices/1.json']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <RackInspector
            lib={lib}
            variants={noopVariantCommands}
            rack={lib.racks.get(rackLoaded.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
            onSelectElement={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: rack_frames/2.json']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <OpticInspector optic={lib.optics.get(opticLoaded.id)!} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: optics/dc1/tr-osfp.json']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector cable={lib.cableMedia.get(cableLoaded.id)!} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: cables/trunks.json']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DesignInspector
            lib={lib}
            design={designLoaded}
            editor={noopDesignEditor}
            onSelectPlacement={() => {}}
            tab="summary"
            onTabChange={() => {}}
            onSelectCable={() => {}}
            onError={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: racks/dsn-loaded.yaml']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DcInspector
            lib={lib}
            designs={() => undefined}
            layout={layoutLoaded}
            editor={noopLayoutEditor}
            selectedColoIds={[]}
            onSelectColos={() => {}}
            onOpenColo={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: layouts/lay-loaded.yaml']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <LayoutInspector
            lib={lib}
            designs={() => undefined}
            layout={layoutLoaded}
            coloId={layoutLoaded.colos[0]?.id}
            editor={noopLayoutEditor}
            onSelect={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: layouts/lay-loaded.yaml']);
    for (const sel of [
      undefined,
      { kind: 'group' as const, name: virtual.groups[0]!.name },
      { kind: 'link' as const, index: 0 },
    ]) {
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <TopoInspector
              lib={lib}
              topoId={topoLoaded.id}
              source={topoLoaded.source}
              virtual={virtual}
              hardware={hw}
              selection={sel}
              onSelect={() => {}}
              onSource={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: topologies/topo-loaded.yaml']);
    }
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <ItemTabs items={<div>Editor</div>} itemCount={2} itemSelected selectedItemId={skuLoaded.id} onLeaveItem={() => {}}>
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: items/vendors.json']);

    const plannedSave = planFolderSave(loaded.folder, projectWithNew);
    const writePaths = new Set(plannedSave.writes.map((w) => w.path));
    for (const p of [
      'devices/default.json',
      'rack_frames/10.json',
      'optics/dc1/tr-osfp.json',
      'cables/trunks.json',
      'racks/dsn-new.json',
      'items/vendors.json',
      'layouts/lay-new.json',
      'topologies/topo-new.yaml',
    ]) {
      expect(writePaths.has(p), p).toBe(true);
    }

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DeviceInspector
            lib={lib}
            device={lib.devices.get(devNew.id)!}
            onChange={() => {}}
            onProfileChange={() => {}}
            selectedPorts={new Set()}
            onSelectPorts={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: devices/default.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <RackInspector
            lib={lib}
            variants={noopVariantCommands}
            rack={lib.racks.get(rackNew.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
            onSelectElement={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: rack_frames/10.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <OpticInspector optic={lib.optics.get(opticNew.id)!} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: optics/dc1/tr-osfp.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector cable={lib.cableMedia.get(cableNew.id)!} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: cables/trunks.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DesignInspector
            lib={lib}
            design={designNew}
            editor={noopDesignEditor}
            onSelectPlacement={() => {}}
            tab="summary"
            onTabChange={() => {}}
            onSelectCable={() => {}}
            onError={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: racks/dsn-new.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <LayoutInspector
            lib={lib}
            designs={() => undefined}
            layout={layoutNew}
            coloId={layoutNew.colos[0]?.id}
            editor={noopLayoutEditor}
            onSelect={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: layouts/lay-new.json (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <TopoInspector
            lib={lib}
            topoId={topoNew.id}
            source={topoNew.source}
            virtual={virtual}
            hardware={hw}
            onSelect={() => {}}
            onSource={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: topologies/topo-new.yaml (new)']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <ItemTabs items={<div>Editor</div>} itemCount={2} itemSelected selectedItemId={skuNew.id} onLeaveItem={() => {}}>
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: items/vendors.json (new)']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <RackInspector
            lib={lib}
            variants={noopVariantCommands}
            rack={lib.racks.get(builtinRack.id)!}
            readOnly
            onChange={() => {}}
            onDuplicate={() => {}}
            onSelectElement={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: Built-in']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <OpticInspector optic={lib.optics.get(builtinOptic.id)!} readOnly onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: Built-in']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector cable={lib.cableMedia.get(builtinCable.id)!} readOnly onChange={() => {}} onDuplicate={() => {}} />,
        ),
      ),
    ).toEqual(['Source: Built-in']);
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <ItemTabs
            items={<div>Generic Editor</div>}
            itemCount={1}
            itemSelected
            selectedItemId={genericVariantId(builtinRack.id)}
            selectedItemBuiltin
            onLeaveItem={() => {}}
          >
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: Built-in']);

    for (const unboundState of [
      { file: undefined, folder: newProjectFolder().folder },
      { file: undefined, folder: undefined },
      { file: { name: 'legacy.dclab.json' }, folder: undefined },
    ]) {
      applySnapshot({ project: projectWithNew, file: unboundState.file, folder: unboundState.folder });
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <DeviceInspector
              lib={lib}
              device={lib.devices.get(devLoaded.id)!}
              onChange={() => {}}
              onProfileChange={() => {}}
              selectedPorts={new Set()}
              onSelectPorts={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <DesignInspector
              lib={lib}
              design={designLoaded}
              editor={noopDesignEditor}
              onSelectPlacement={() => {}}
              tab="summary"
              onTabChange={() => {}}
              onSelectCable={() => {}}
              onError={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <LayoutInspector
              lib={lib}
              designs={() => undefined}
              layout={layoutLoaded}
              coloId={layoutLoaded.colos[0]?.id}
              editor={noopLayoutEditor}
              onSelect={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <TopoInspector
              lib={lib}
              topoId={topoLoaded.id}
              source={topoLoaded.source}
              virtual={virtual}
              hardware={hw}
              onSelect={() => {}}
              onSource={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <ItemTabs items={<div>Editor</div>} itemCount={2} itemSelected selectedItemId={skuLoaded.id} onLeaveItem={() => {}}>
              <div>Type</div>
            </ItemTabs>,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <RackInspector
              lib={lib}
              variants={noopVariantCommands}
              rack={lib.racks.get(builtinRack.id)!}
              readOnly
              onChange={() => {}}
              onDuplicate={() => {}}
              onSelectElement={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Built-in']);
    }
  });

  it('wires full module SSR, item ID rename undo/redo, and synthesized Generic item materialization', async () => {
    const builtinOptic = BUILTIN_CATALOG.optics[0]!;
    const builtinRack = BUILTIN_CATALOG.racks[0]!;
    const customOpticSku: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'optic-sku-1',
      name: 'Acme OPT-1',
      target: 'optic',
      itemId: builtinOptic.id,
      vendor: 'Acme',
      model: 'OPT-1',
      properties: {},
    };
    const customRackSku: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'rack-sku-new',
      name: 'Acme RK-NEW',
      target: 'rack',
      itemId: builtinRack.id,
      vendor: 'Acme',
      model: 'RK-NEW',
      properties: {},
    };
    const devA = { ...newDevice('leaf-a'), name: 'Leaf A' };

    const loaded = await loadProjectFolder(
      createRawDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Module Wiring Test',
          devices: [{ schema: SECTION_SCHEMAS.devices, path: 'devices/**/sw-*.json' }],
          items: [{ schema: SECTION_SCHEMAS.items, path: 'items/*.json' }],
        }),
        'items/optics-skus.json': jsonText([serializeFolderItem('items', customOpticSku)]),
      }),
    );
    expect(loaded.problems).toEqual([]);

    const folderRef: FolderRef = { kind: 'directory', name: 'mod-folder' };
    applySnapshot({
      project: { ...loaded.project, devices: [devA], variants: [...loaded.project.variants, customRackSku] },
      file: folderRef,
      folder: loaded.folder,
      savedProject: loaded.project,
      selected: {
        ...useAppStore.getState().selected,
        devices: devA.id,
        optics: toItemKey(customOpticSku.id),
        racks: toItemKey(customRackSku.id),
      },
    });

    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/sw-default.json (new)',
    ]);
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: items/optics-skus.json']);

    applySnapshot({
      selected: { ...useAppStore.getState().selected, optics: toKey({ catalog: 'optic', id: builtinOptic.id }) },
    });
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: Built-in']);
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual([
      'Source: items/optics-skus.json (new)',
    ]);

    useAppStore.getState().renameItem('variants', 'optic-sku-1', 'optic-sku-renamed');
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-renamed')).toBe('items/optics-skus.json');
    useAppStore.getState().undo();
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-1')).toBe('items/optics-skus.json');
    useAppStore.getState().redo();
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-renamed')).toBe('items/optics-skus.json');

    const rail = await loadExampleFolder();
    const railFolderRef: FolderRef = { kind: 'directory', name: 'rail-32plane-512su-8x100g' };
    applySnapshot({
      project: rail.project,
      file: railFolderRef,
      folder: rail.folder,
      savedProject: rail.project,
      selected: { ...useAppStore.getState().selected, devices: toItemKey(genericVariantId('gpu-tray-1ru-lc-4x800g')) },
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: devices/default.json']);

    const devSaved = { ...newDevice('acme-leaf'), name: 'Acme Leaf Switch' };
    const devUnsaved = { ...newDevice('acme-spine'), name: 'Acme Spine Switch' };
    const rackSaved = { ...newRack('acme-48ru'), name: 'Acme 48RU Rack' };
    const rackUnsaved = { ...newRack('acme-52ou'), name: 'Acme 52OU Rack' };
    const opticSaved = { ...newOptic('acme-dr8', 'module'), name: 'Acme 800G DR8' };
    const opticUnsaved = { ...newOptic('acme-fr4', 'module'), name: 'Acme 400G FR4' };
    const cableSaved = { ...newCable('acme-trunk'), name: 'Acme SMF Trunk' };
    const cableUnsaved = { ...newCable('acme-dac'), name: 'Acme DAC' };

    const acmeLoaded = await loadProjectFolder(
      createRawDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Acme Cluster',
          devices: [
            { schema: SECTION_SCHEMAS.devices, path: 'devices/default.json' },
            { schema: SECTION_SCHEMAS.devices, path: 'devices/*.json' },
          ],
          rack_frames: [
            { schema: SECTION_SCHEMAS.rack_frames, path: 'rack_frames/default.json' },
            { schema: SECTION_SCHEMAS.rack_frames, path: 'rack_frames/*.json' },
          ],
          optics: [{ schema: SECTION_SCHEMAS.optics, path: 'optics/dc1/*.json' }],
          cables: [{ schema: SECTION_SCHEMAS.cables, path: 'cables/*.json' }],
          items: [
            { schema: SECTION_SCHEMAS.items, path: 'items/default.json' },
            { schema: SECTION_SCHEMAS.items, path: 'items/*.json' },
          ],
        }),
        'devices/default.json': jsonText([serializeFolderItem('devices', devSaved)]),
        'rack_frames/default.json': jsonText([serializeFolderItem('rack_frames', rackSaved)]),
        'optics/dc1/modules.json': jsonText([serializeFolderItem('optics', opticSaved)]),
        'cables/trunks.json': jsonText([serializeFolderItem('cables', cableSaved)]),
      }),
    );
    expect(acmeLoaded.problems).toEqual([]);
    expect(planFolderSave(acmeLoaded.folder, acmeLoaded.project)).toEqual({ writes: [], deletes: [] });

    const acmeFolderRef: FolderRef = { kind: 'directory', name: 'acme-cluster' };
    applySnapshot({
      project: acmeLoaded.project,
      file: acmeFolderRef,
      folder: acmeLoaded.folder,
      savedProject: acmeLoaded.project,
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId(devSaved.id)),
        racks: toItemKey(genericVariantId(rackSaved.id)),
        optics: toItemKey(genericVariantId(opticSaved.id)),
      },
    });

    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: devices/default.json']);
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual(['Source: rack_frames/default.json']);
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: optics/dc1/modules.json']);

    applySnapshot({
      selected: { ...useAppStore.getState().selected, optics: toItemKey(genericVariantId(cableSaved.id)) },
    });
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: cables/trunks.json']);

    applySnapshot({ file: undefined, folder: newProjectFolder().folder });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: Not saved yet']);
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual(['Source: Not saved yet']);
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: Not saved yet']);

    const projectWithUnsaved: Project = {
      ...acmeLoaded.project,
      devices: [...acmeLoaded.project.devices, devUnsaved],
      racks: [...acmeLoaded.project.racks, rackUnsaved],
      optics: [...acmeLoaded.project.optics, opticUnsaved],
      cableMedia: [...acmeLoaded.project.cableMedia, cableUnsaved],
    };
    applySnapshot({
      project: projectWithUnsaved,
      file: acmeFolderRef,
      folder: acmeLoaded.folder,
      savedProject: acmeLoaded.project,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(devUnsaved.id))).toBe(
      'devices/default.json (new)',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(rackUnsaved.id))).toBe(
      'rack_frames/default.json (new)',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(opticUnsaved.id))).toBe(
      'optics/dc1/modules.json (new)',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(cableUnsaved.id))).toBe(
      'cables/trunks.json (new)',
    );

    const typeSavePlan = planFolderSave(acmeLoaded.folder, projectWithUnsaved);
    expect(typeSavePlan.writes.some((w) => w.path.startsWith('items/'))).toBe(false);
    const folderAfterTypeSave = applyFolderWrites(acmeLoaded.folder, projectWithUnsaved, typeSavePlan);
    applySnapshot({
      project: projectWithUnsaved,
      folder: folderAfterTypeSave,
      savedProject: projectWithUnsaved,
      selected: { ...useAppStore.getState().selected, devices: toItemKey(genericVariantId(devSaved.id)) },
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(devUnsaved.id))).toBe(
      'devices/default.json',
    );

    useAppStore.getState().renameItem('devices', devSaved.id, 'acme-leaf-v2');
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: useAppStore.getState().selected,
    });
    expect(useAppStore.getState().selected.devices).toBe(toItemKey(genericVariantId('acme-leaf-v2')));
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: devices/default.json']);
    useAppStore.getState().undo();
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(devSaved.id))).toBe('devices/default.json');
    useAppStore.getState().redo();
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('acme-leaf-v2'))).toBe(
      'devices/default.json',
    );

    applySnapshot({
      selected: { ...useAppStore.getState().selected, devices: toItemKey(genericVariantId('acme-leaf-v2')) },
    });
    const propDef = newPropertyDef('lead-time', 'Lead time', ['device']);
    useAppStore.getState().upsertPropertyDef(propDef);
    useAppStore.getState().upsert('variants', {
      schema: ITEM_SCHEMA,
      id: genericVariantId('acme-leaf-v2'),
      name: 'Generic Acme Leaf Switch',
      target: 'device',
      itemId: 'acme-leaf-v2',
      vendor: 'Generic',
      model: 'Acme Leaf Switch',
      properties: { 'lead-time': '6 weeks' },
    });
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: useAppStore.getState().selected,
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: items/default.json (new)']);

    useAppStore.getState().undo();
    applySnapshot({
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: { ...useAppStore.getState().selected, devices: toItemKey(genericVariantId('acme-leaf-v2')) },
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: devices/default.json']);

    useAppStore.getState().redo();
    const curState = useAppStore.getState();
    const genericPlan = planFolderSave(curState.folder!, curState.project);
    expect(genericPlan.writes.map((w) => w.path)).toContain('items/default.json');
    const folderAfterGenericSave = applyFolderWrites(curState.folder!, curState.project, genericPlan);
    applySnapshot({
      project: curState.project,
      folder: folderAfterGenericSave,
      savedProject: curState.project,
      selected: { ...curState.selected, devices: toItemKey(genericVariantId('acme-leaf-v2')) },
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual(['Source: items/default.json']);
  });
});
