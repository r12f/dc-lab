import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { loadExampleFolder } from './example-project';
import { newDesign } from '../design/factory';
import { newDevice } from '../device/factory';
import { genericVariantId, ITEM_SCHEMA, type ItemVariant } from '../items/types';
import { newLayout } from '../layout/factory';
import { Library } from '../library/library';
import { newCable, newOptic } from '../optics/factory';
import { newPropertyDef } from '../properties/properties';
import {
  applyFolderWrites,
  loadProjectFolder,
  newProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_SCHEMA,
  resolveFolderItemFile,
  SECTION_SCHEMAS,
  serializeFolderItem,
  type FolderFileRead,
  type ProjectDirectory,
  type ProjectFolder,
} from '../project/folder';
import type { Project } from '../project/types';
import { newRack } from '../rack/types';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { topoHardware } from '../topo/hardware';
import { parseVirtual, TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import type { FileRef, FolderRef } from '../../io/file-gateway';
import { selectItemSource } from '../../state/file-slice';
import { useAppStore } from '../../state/store';
import { DeviceInspector } from '../../features/devices/device-inspector';
import { DevicesModule } from '../../features/devices/devices-module';
import { RackInspector } from '../../features/racks/rack-inspector';
import { RacksModule } from '../../features/racks/racks-module';
import { OpticInspector } from '../../features/optics/optic-inspector';
import { CableInspector } from '../../features/optics/cable-inspector';
import { OpticsModule } from '../../features/optics/optics-module';
import { toKey } from '../../features/optics/catalog-ref';
import { toItemKey } from '../../features/items/item-key';
import { ItemTabs } from '../../features/items/item-tabs';
import { DesignInspector } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { DcInspector, LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { TopoInspector } from '../../features/topo/topo-inspector';

function jsonText(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

function memoryDir(files: Readonly<Record<string, string>>): ProjectDirectory {
  return {
    async list() {
      return Object.keys(files);
    },
    async read(path: string): Promise<FolderFileRead> {
      if (!Object.hasOwn(files, path)) throw new Error(`ENOENT: ${path}`);
      return { text: files[path], lastModified: 1000 };
    },
  };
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
  return [...html.matchAll(/<p class="muted item-source">([^<]+)<\/p>/g)].map((m) => m[1]);
}

describe('Inspector item Source: line (devices.right.source) and selectItemSource', () => {
  it('resolves loaded files, planFolderSave new-item targets, Built-in items, and unbound Not saved yet states across all 8 inspectors in SSR', async () => {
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
    const topoLoaded: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'topo-loaded',
      name: 'Loaded Fabric',
      source: SAMPLE_TOPOLOGY,
    };
    const topoNew: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'topo-new',
      name: 'Unsaved Pod',
      source: SAMPLE_TOPOLOGY,
    };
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

    const dir = memoryDir({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Campus Folder',
        devices: [
          { schema: SECTION_SCHEMAS.devices, path: 'devices/default.json' },
          { schema: SECTION_SCHEMAS.devices, path: 'devices/*.json' },
        ],
        rack_frames: [
          { schema: SECTION_SCHEMAS.rack_frames, path: 'rack_frames/*.json' },
        ],
        optics: [
          { schema: SECTION_SCHEMAS.optics, path: 'optics/**/tr-*.json' },
        ],
        cables: [
          { schema: SECTION_SCHEMAS.cables, path: 'cables/default.json' },
          { schema: SECTION_SCHEMAS.cables, path: 'cables/*.json' },
        ],
        racks: [
          { schema: SECTION_SCHEMAS.racks, path: 'racks/default.json' },
          { schema: SECTION_SCHEMAS.racks, path: 'racks/*.json' },
        ],
        items: [
          { schema: SECTION_SCHEMAS.items, path: 'items/default.json' },
          { schema: SECTION_SCHEMAS.items, path: 'items/*.json' },
        ],
        layouts: [
          { schema: SECTION_SCHEMAS.layouts, path: 'layouts/default.json' },
          { schema: SECTION_SCHEMAS.layouts, path: 'layouts/*.json' },
        ],
        topologies: [
          { schema: SECTION_SCHEMAS.topologies, path: 'topologies/default.json' },
          { schema: SECTION_SCHEMAS.topologies, path: 'topologies/*.json' },
        ],
      }),
      'devices/default.json': jsonText([]),
      'devices/1.json': jsonText(serializeFolderItem('devices', devLoaded)),
      'rack_frames/2.json': jsonText(serializeFolderItem('rack_frames', rackLoaded)),
      'rack_frames/10.json': jsonText([]),
      'optics/dc1/tr-osfp.json': jsonText(serializeFolderItem('optics', opticLoaded)),
      'cables/trunks.json': jsonText([serializeFolderItem('cables', cableLoaded)]),
      'racks/compute.json': jsonText(serializeFolderItem('racks', designLoaded)),
      'items/vendors.json': jsonText([serializeFolderItem('items', skuLoaded)]),
      'layouts/campus.json': jsonText(serializeFolderItem('layouts', layoutLoaded)),
      'topologies/default.json': jsonText([]),
      'topologies/fabric.json': jsonText(serializeFolderItem('topologies', topoLoaded)),
    });

    const loaded = await loadProjectFolder(dir);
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
    applySnapshot({
      project: projectWithNew,
      file: folderRef,
      folder: loaded.folder,
      savedProject: loaded.project,
    });

    const lib = new Library(
      SHIPPED_CATALOG,
      projectWithNew,
      projectWithNew.hiddenBuiltins,
      projectWithNew.builtinProperties,
      projectWithNew.builtinProfiles,
    );
    const virtual = parseVirtual(SAMPLE_TOPOLOGY);
    const hw = topoHardware(lib, virtual);

    const builtinDev = SHIPPED_CATALOG.devices[0]!;
    const builtinRack = SHIPPED_CATALOG.racks[0]!;
    const builtinOptic = SHIPPED_CATALOG.optics[0]!;
    const builtinCable = SHIPPED_CATALOG.cableMedia[0]!;

    // 1. Loaded items show their exact matched file across all 8 inspectors:
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DeviceInspector
            lib={lib}
            device={lib.devices.get(devLoaded.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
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
          <OpticInspector
            optic={lib.optics.get(opticLoaded.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: optics/dc1/tr-osfp.json']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector
            cable={lib.cableMedia.get(cableLoaded.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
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
    ).toEqual(['Source: racks/compute.json']);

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
    ).toEqual(['Source: layouts/campus.json']);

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
    ).toEqual(['Source: layouts/campus.json']);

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
              topoName={topoLoaded.name}
              source={topoLoaded.source}
              virtual={virtual}
              hardware={hw}
              selection={sel}
              onSelect={() => {}}
              onSource={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: topologies/fabric.json']);
    }

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <ItemTabs
            items={<div>Editor</div>}
            itemCount={2}
            itemSelected
            selectedItemId={skuLoaded.id}
            onLeaveItem={() => {}}
          >
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: items/vendors.json']);

    // 2. Unsaved items in a bound folder show `<target> (new)` matching `planFolderSave`'s exact write targets:
    const plannedWrites = planFolderSave(loaded.folder, projectWithNew);
    const writePaths = new Set(plannedWrites.map((w) => w.path));
    // `devices/default.json` exists on disk and matches Entry 0 (`devices/default.json`):
    expect(writePaths.has('devices/default.json')).toBe(true);
    // `rack_frames/*.json` matches both `rack_frames/10.json` and `rack_frames/2.json`; Unicode code-point order picks `10.json` first:
    expect(writePaths.has('rack_frames/10.json')).toBe(true);
    // `optics/**/tr-*.json` already matches `optics/dc1/tr-osfp.json`:
    expect(writePaths.has('optics/dc1/tr-osfp.json')).toBe(true);
    // `cables/default.json` is absent on disk while Entry 1 (`cables/*.json`) matches `cables/trunks.json`:
    expect(writePaths.has('cables/trunks.json')).toBe(true);
    // `racks/default.json` is absent on disk while Entry 1 (`racks/*.json`) matches `racks/compute.json`:
    expect(writePaths.has('racks/compute.json')).toBe(true);
    // `items/default.json` is absent on disk while Entry 1 (`items/*.json`) matches `items/vendors.json`:
    expect(writePaths.has('items/vendors.json')).toBe(true);
    // `layouts/default.json` is absent on disk while Entry 1 (`layouts/*.json`) matches `layouts/campus.json`:
    expect(writePaths.has('layouts/campus.json')).toBe(true);
    // `topologies/default.json` exists on disk and matches Entry 0 (`topologies/default.json`):
    expect(writePaths.has('topologies/default.json')).toBe(true);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DeviceInspector
            lib={lib}
            device={lib.devices.get(devNew.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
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
          <OpticInspector
            optic={lib.optics.get(opticNew.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: optics/dc1/tr-osfp.json (new)']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector
            cable={lib.cableMedia.get(cableNew.id)!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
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
    ).toEqual(['Source: racks/compute.json (new)']);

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
    ).toEqual(['Source: layouts/campus.json (new)']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <TopoInspector
            lib={lib}
            topoId={topoNew.id}
            topoName={topoNew.name}
            source={topoNew.source}
            virtual={virtual}
            hardware={hw}
            onSelect={() => {}}
            onSource={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: topologies/default.json (new)']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <ItemTabs
            items={<div>Editor</div>}
            itemCount={2}
            itemSelected
            selectedItemId={skuNew.id}
            onLeaveItem={() => {}}
          >
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: items/vendors.json (new)']);

    // 3. Built-in catalog items show `Source: Built-in` even while a folder is bound:
    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <DeviceInspector
            lib={lib}
            device={lib.devices.get(builtinDev.id)!}
            readOnly
            onChange={() => {}}
            onDuplicate={() => {}}
            onProfileChange={() => {}}
            selectedPorts={new Set()}
            onSelectPorts={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: Built-in']);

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
          <OpticInspector
            optic={lib.optics.get(builtinOptic.id)!}
            readOnly
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
        ),
      ),
    ).toEqual(['Source: Built-in']);

    expect(
      extractSourceLines(
        renderToStaticMarkup(
          <CableInspector
            cable={lib.cableMedia.get(builtinCable.id)!}
            readOnly
            onChange={() => {}}
            onDuplicate={() => {}}
          />,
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
            selectedItemId={genericVariantId(builtinDev.id)}
            selectedItemBuiltin
            onLeaveItem={() => {}}
          >
            <div>Type</div>
          </ItemTabs>,
        ),
      ),
    ).toEqual(['Source: Built-in']);

    // 4. After saving writes (`applyFolderWrites`), `(new)` items drop `(new)` and show their saved file:
    const savedFolder = applyFolderWrites(loaded.folder, projectWithNew, plannedWrites);
    applySnapshot({ folder: savedFolder, savedProject: projectWithNew });
    expect(selectItemSource(useAppStore.getState(), 'devices', devNew.id)).toBe('devices/default.json');
    expect(selectItemSource(useAppStore.getState(), 'rack_frames', rackNew.id)).toBe('rack_frames/10.json');
    expect(selectItemSource(useAppStore.getState(), 'optics', opticNew.id)).toBe('optics/dc1/tr-osfp.json');
    expect(selectItemSource(useAppStore.getState(), 'items', skuNew.id)).toBe('items/vendors.json');

    // Empty bound folder (`newProjectFolder().folder` bound to a directory) resolves `<section>/default.json (new)`:
    applySnapshot({
      project: projectWithNew,
      file: folderRef,
      folder: newProjectFolder().folder,
    });
    expect(selectItemSource(useAppStore.getState(), 'devices', devNew.id)).toBe('devices/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'cables', cableNew.id)).toBe('cables/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'racks', designNew.id)).toBe('racks/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'items', skuNew.id)).toBe('items/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'layouts', layoutNew.id)).toBe('layouts/default.json (new)');

    // 5. Unbound project states (new project before first save, and opened legacy single-file project) show `Source: Not saved yet`
    //    for project items while still showing `Source: Built-in` for built-in items:
    for (const unboundState of [
      // New project before first save (`folder` exists in memory, `file` is `undefined`):
      { file: undefined, folder: newProjectFolder().folder },
      // Legacy `dc-lab/project@1` / standalone JSON opened (`folder` is `undefined`):
      { file: undefined, folder: undefined },
      { file: { name: 'legacy.dclab.json' }, folder: undefined },
    ]) {
      applySnapshot({
        project: projectWithNew,
        file: unboundState.file,
        folder: unboundState.folder,
      });

      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <DeviceInspector
              lib={lib}
              device={lib.devices.get(devLoaded.id)!}
              readOnly={false}
              onChange={() => {}}
              onDuplicate={() => {}}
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
              topoName={topoLoaded.name}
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
            <ItemTabs
              items={<div>Editor</div>}
              itemCount={2}
              itemSelected
              selectedItemId={skuLoaded.id}
              onLeaveItem={() => {}}
            >
              <div>Type</div>
            </ItemTabs>,
          ),
        ),
      ).toEqual(['Source: Not saved yet']);

      // Built-in still shows `Source: Built-in` when unbound:
      expect(
        extractSourceLines(
          renderToStaticMarkup(
            <DeviceInspector
              lib={lib}
              device={lib.devices.get(builtinDev.id)!}
              readOnly
              onChange={() => {}}
              onDuplicate={() => {}}
              onProfileChange={() => {}}
              selectedPorts={new Set()}
              onSelectPorts={() => {}}
            />,
          ),
        ),
      ).toEqual(['Source: Built-in']);
    }
  });

  it('wires full module SSR (DevicesModule, OpticsModule, RacksModule), wildcard fallback derivation, and item ID renames', async () => {
    const builtinOptic = SHIPPED_CATALOG.optics[0]!;
    const builtinRack = SHIPPED_CATALOG.racks[0]!;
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

    const dir = memoryDir({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Module Wiring Test',
        devices: [{ schema: SECTION_SCHEMAS.devices, path: 'devices/**/sw-*.json' }],
        items: [{ schema: SECTION_SCHEMAS.items, path: 'items/*.json' }],
      }),
      'items/optics-skus.json': jsonText([serializeFolderItem('items', customOpticSku)]),
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);

    // `devices/**/sw-*.json` has no matched files yet -> `defaultPathForGlob` derives `devices/sw-default.json`:
    expect(resolveFolderItemFile(loaded.folder, 'devices', devA.id)).toEqual({
      path: 'devices/sw-default.json',
      isNew: true,
    });

    const project: Project = {
      ...loaded.project,
      devices: [devA],
      variants: [...loaded.project.variants, customRackSku],
    };

    const folderRef: FolderRef = { kind: 'directory', name: 'mod-folder' };
    applySnapshot({
      project,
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

    // DevicesModule on `Item type` tab for unsaved `leaf-a`:
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/sw-default.json (new)',
    ]);

    // OpticsModule with child vendor item `optic-sku-1` selected on a built-in optic:
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual([
      'Source: items/optics-skus.json',
    ]);

    // OpticsModule with parent built-in optic selected on `Item type` tab:
    applySnapshot({
      selected: {
        ...useAppStore.getState().selected,
        optics: toKey({ catalog: 'optic', id: builtinOptic.id }),
      },
    });
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual(['Source: Built-in']);

    // RacksModule with unsaved child vendor item `rack-sku-new` selected -> appends to first matched `items/*.json` (`items/optics-skus.json`):
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual([
      'Source: items/optics-skus.json (new)',
    ]);

    // Renaming a loaded item ID preserves its existing source file across rename + undo + redo:
    useAppStore.getState().renameItem('variants', 'optic-sku-1', 'optic-sku-renamed');
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-renamed')).toBe('items/optics-skus.json');

    useAppStore.getState().undo();
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-1')).toBe('items/optics-skus.json');

    useAppStore.getState().redo();
    expect(selectItemSource(useAppStore.getState(), 'items', 'optic-sku-renamed')).toBe('items/optics-skus.json');
  });

  it('resolves synthesized Generic items of project catalog types to their parent catalog source across Devices, Optics & Cables, Racks, and examples/rail-32plane-512su-8x100g', async () => {
    // 1. Shipped `examples/rail-32plane-512su-8x100g` folder: clean load with 0 planned writes
    const rail = await loadExampleFolder();
    expect(rail.problems).toEqual([]);
    expect(planFolderSave(rail.folder, rail.project)).toEqual([]);

    const railFolderRef: FolderRef = { kind: 'directory', name: 'rail-32plane-512su-8x100g' };
    applySnapshot({
      project: rail.project,
      file: railFolderRef,
      folder: rail.folder,
      savedProject: rail.project,
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId('gpu-tray-1ru-lc-4x800g')),
      },
    });
    expect(selectItemSource(useAppStore.getState(), 'devices', 'gpu-tray-1ru-lc-4x800g')).toBe(
      'devices/default.json',
    );
    expect(
      selectItemSource(useAppStore.getState(), 'items', genericVariantId('gpu-tray-1ru-lc-4x800g')),
    ).toBe('devices/default.json');
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/default.json',
    ]);

    // 2. Saved and unsaved project catalog types across all 4 catalog sections (Devices, Racks, Optics, Cables)
    const devSaved = { ...newDevice('acme-leaf'), name: 'Acme Leaf Switch' };
    const devUnsaved = { ...newDevice('acme-spine'), name: 'Acme Spine Switch' };
    const rackSaved = { ...newRack('acme-48ru'), name: 'Acme 48RU Rack' };
    const rackUnsaved = { ...newRack('acme-52ou'), name: 'Acme 52OU Rack' };
    const opticSaved = { ...newOptic('acme-dr8', 'module'), name: 'Acme 800G DR8' };
    const opticUnsaved = { ...newOptic('acme-fr4', 'module'), name: 'Acme 400G FR4' };
    const cableSaved = { ...newCable('acme-trunk'), name: 'Acme SMF Trunk' };
    const cableUnsaved = { ...newCable('acme-dac'), name: 'Acme DAC' };

    const dir = memoryDir({
      [PROJECT_FOLDER_ENTRY]: jsonText({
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
        optics: [
          { schema: SECTION_SCHEMAS.optics, path: 'optics/dc1/*.json' },
        ],
        cables: [
          { schema: SECTION_SCHEMAS.cables, path: 'cables/*.json' },
        ],
        items: [
          { schema: SECTION_SCHEMAS.items, path: 'items/default.json' },
          { schema: SECTION_SCHEMAS.items, path: 'items/*.json' },
        ],
      }),
      'devices/default.json': jsonText([serializeFolderItem('devices', devSaved)]),
      'rack_frames/default.json': jsonText([serializeFolderItem('rack_frames', rackSaved)]),
      'optics/dc1/modules.json': jsonText([serializeFolderItem('optics', opticSaved)]),
      'cables/trunks.json': jsonText([serializeFolderItem('cables', cableSaved)]),
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual([]);

    const folderRef: FolderRef = { kind: 'directory', name: 'acme-cluster' };
    applySnapshot({
      project: loaded.project,
      file: folderRef,
      folder: loaded.folder,
      savedProject: loaded.project,
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId(devSaved.id)),
        racks: toItemKey(genericVariantId(rackSaved.id)),
        optics: toItemKey(genericVariantId(opticSaved.id)),
      },
    });

    // Clean saved catalog types -> synthesized Generic items show their saved parent catalog file (never `(new)` or `items/default.json`):
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/default.json',
    ]);
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual([
      'Source: rack_frames/default.json',
    ]);
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual([
      'Source: optics/dc1/modules.json',
    ]);
    applySnapshot({
      selected: {
        ...useAppStore.getState().selected,
        optics: toItemKey(genericVariantId(cableSaved.id)),
      },
    });
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual([
      'Source: cables/trunks.json',
    ]);

    // Unbound project -> synthesized Generic items of project catalog types show `Source: Not saved yet`:
    applySnapshot({ file: undefined, folder: newProjectFolder().folder });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: Not saved yet',
    ]);
    expect(extractSourceLines(renderToStaticMarkup(<RacksModule />))).toEqual([
      'Source: Not saved yet',
    ]);
    expect(extractSourceLines(renderToStaticMarkup(<OpticsModule />))).toEqual([
      'Source: Not saved yet',
    ]);

    // Re-bind folder and add unsaved catalog types -> synthesized Generic items show the parent catalog write target `(new)`,
    // and transition to the saved parent file once saved (with no `items/default.json` written):
    const projectWithUnsavedTypes: Project = {
      ...loaded.project,
      devices: [...loaded.project.devices, devUnsaved],
      racks: [...loaded.project.racks, rackUnsaved],
      optics: [...loaded.project.optics, opticUnsaved],
      cableMedia: [...loaded.project.cableMedia, cableUnsaved],
    };
    applySnapshot({
      project: projectWithUnsavedTypes,
      file: folderRef,
      folder: loaded.folder,
      savedProject: loaded.project,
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

    const typeSaveWrites = planFolderSave(loaded.folder, projectWithUnsavedTypes);
    expect(typeSaveWrites.some((w) => w.path.startsWith('items/'))).toBe(false);
    const folderAfterTypeSave = applyFolderWrites(loaded.folder, projectWithUnsavedTypes, typeSaveWrites);
    applySnapshot({
      project: projectWithUnsavedTypes,
      folder: folderAfterTypeSave,
      savedProject: projectWithUnsavedTypes,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(devUnsaved.id))).toBe(
      'devices/default.json',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(rackUnsaved.id))).toBe(
      'rack_frames/default.json',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(opticUnsaved.id))).toBe(
      'optics/dc1/modules.json',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(cableUnsaved.id))).toBe(
      'cables/trunks.json',
    );

    // 3. Renaming a saved catalog item ID while its synthesized Generic item is selected preserves its saved catalog source across undo/redo:
    applySnapshot({
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId(devSaved.id)),
      },
    });
    useAppStore.getState().renameItem('devices', devSaved.id, 'acme-leaf-v2');
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: useAppStore.getState().selected,
    });
    expect(useAppStore.getState().selected.devices).toBe(toItemKey(genericVariantId('acme-leaf-v2')));
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/default.json',
    ]);
    useAppStore.getState().undo();
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: useAppStore.getState().selected,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(devSaved.id))).toBe(
      'devices/default.json',
    );
    useAppStore.getState().redo();
    Object.assign(useAppStore.getInitialState(), {
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: useAppStore.getState().selected,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('acme-leaf-v2'))).toBe(
      'devices/default.json',
    );

    // 4. Materializing a Generic item in `project.variants` (e.g. setting a custom property) switches its source to `items/default.json (new)`,
    //    `planFolderSave` writes `items/default.json`, saving clears `(new)`, and `undo` before save reverts to `devices/default.json`:
    applySnapshot({
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId('acme-leaf-v2')),
      },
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
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: items/default.json (new)',
    ]);

    // Undo variant materialization -> back to synthesized Generic -> `devices/default.json`
    useAppStore.getState().undo();
    applySnapshot({
      project: useAppStore.getState().project,
      folder: useAppStore.getState().folder,
      selected: {
        ...useAppStore.getState().selected,
        devices: toItemKey(genericVariantId('acme-leaf-v2')),
      },
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: devices/default.json',
    ]);

    // Redo variant materialization + flush `planFolderSave` -> `items/default.json` IS written and `(new)` clears
    useAppStore.getState().redo();
    const curState = useAppStore.getState();
    const genericWrites = planFolderSave(curState.folder!, curState.project);
    expect(genericWrites.map((w) => w.path)).toContain('items/default.json');
    const folderAfterGenericSave = applyFolderWrites(curState.folder!, curState.project, genericWrites);
    applySnapshot({
      project: curState.project,
      folder: folderAfterGenericSave,
      savedProject: curState.project,
      selected: {
        ...curState.selected,
        devices: toItemKey(genericVariantId('acme-leaf-v2')),
      },
    });
    expect(extractSourceLines(renderToStaticMarkup(<DevicesModule />))).toEqual([
      'Source: items/default.json',
    ]);

    // 5. `ownerSection` disambiguates synthesized Generic items when two catalog sections share the same base ID:
    const sharedId = SHIPPED_CATALOG.devices[0]!.id;
    const rackSameId = { ...newRack(sharedId), name: 'Custom Same-ID Rack' };
    const sharedDir = memoryDir({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Shared ID Folder',
        rack_frames: [{ schema: SECTION_SCHEMAS.rack_frames, path: 'rack_frames/*.json' }],
      }),
      'rack_frames/custom.json': jsonText([serializeFolderItem('rack_frames', rackSameId)]),
    });
    const sharedLoaded = await loadProjectFolder(sharedDir);
    expect(sharedLoaded.problems).toEqual([]);
    applySnapshot({
      project: sharedLoaded.project,
      file: folderRef,
      folder: sharedLoaded.folder,
      savedProject: sharedLoaded.project,
    });
    expect(
      selectItemSource(useAppStore.getState(), 'items', genericVariantId(sharedId), undefined, 'devices'),
    ).toBe('Built-in');
    expect(
      selectItemSource(useAppStore.getState(), 'items', genericVariantId(sharedId), undefined, 'rack_frames'),
    ).toBe('rack_frames/custom.json');
  });
});
