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
  resolveFolderItemFile,
  SECTION_SCHEMAS,
  serializeFolderItem,
} from '../domain/project/folder';
import type { Project } from '../domain/project/types';
import { newRack } from '../domain/rack/types';
import { SAMPLE_TOPOLOGY } from '../domain/topo/sample';
import { stringifyYamlData } from '../domain/yaml';
import type { FolderRef } from '../io/file-gateway';
import { createRawDirectory, loadExampleFolder } from '../test/examples';
import { selectItemSource } from './file-slice';
import { useAppStore } from './store';

function jsonText(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

const baseline = (() => {
  const s = useAppStore.getInitialState();
  return {
    project: s.project,
    file: s.file,
    folder: s.folder,
    savedProject: s.savedProject,
    selected: structuredClone(s.selected),
  };
})();

afterEach(() => {
  const patch = {
    project: baseline.project,
    file: baseline.file,
    folder: baseline.folder,
    savedProject: baseline.savedProject,
    selected: structuredClone(baseline.selected),
  };
  Object.assign(useAppStore.getInitialState(), patch);
  useAppStore.setState(patch);
});

describe('selectItemSource and resolveFolderItemFile', () => {
  it('tracks saved targets, (new) transitions after applyFolderWrites, empty bound folder defaults, and wildcard fallback', async () => {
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

    const dir = createRawDirectory({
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
      'topologies/topo-loaded.yaml': SAMPLE_TOPOLOGY,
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
      topologies: [...loaded.project.topologies, { id: 'topo-new', source: SAMPLE_TOPOLOGY }],
    };

    const plannedSave = planFolderSave(loaded.folder, projectWithNew);
    const savedFolder = applyFolderWrites(loaded.folder, projectWithNew, plannedSave);
    const folderRef: FolderRef = { kind: 'directory', name: 'campus-folder' };
    useAppStore.setState({ project: projectWithNew, file: folderRef, folder: savedFolder, savedProject: projectWithNew });

    expect(selectItemSource(useAppStore.getState(), 'devices', devNew.id)).toBe('devices/default.json');
    expect(selectItemSource(useAppStore.getState(), 'rack_frames', rackNew.id)).toBe('rack_frames/10.json');
    expect(selectItemSource(useAppStore.getState(), 'optics', opticNew.id)).toBe('optics/dc1/tr-osfp.json');
    expect(selectItemSource(useAppStore.getState(), 'items', skuNew.id)).toBe('items/vendors.json');
    expect(selectItemSource(useAppStore.getState(), 'racks', designNew.id)).toBe('racks/dsn-new.json');
    expect(selectItemSource(useAppStore.getState(), 'layouts', layoutNew.id)).toBe('layouts/lay-new.json');
    expect(selectItemSource(useAppStore.getState(), 'topologies', 'topo-new')).toBe('topologies/topo-new.yaml');

    useAppStore.setState({ folder: newProjectFolder().folder });
    expect(selectItemSource(useAppStore.getState(), 'devices', devNew.id)).toBe('devices/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'cables', cableNew.id)).toBe('cables/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'racks', designNew.id)).toBe('racks/dsn-new.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'items', skuNew.id)).toBe('items/default.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'layouts', layoutNew.id)).toBe('layouts/lay-new.json (new)');
    expect(selectItemSource(useAppStore.getState(), 'topologies', 'topo-new')).toBe('topologies/topo-new.yaml (new)');

    const wildLoaded = await loadProjectFolder(
      createRawDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Wildcard Fallback',
          devices: [{ schema: SECTION_SCHEMAS.devices, path: 'devices/**/sw-*.json' }],
        }),
      }),
    );
    expect(resolveFolderItemFile(wildLoaded.folder, 'devices', 'leaf-a')).toEqual({
      path: 'devices/sw-default.json',
      isNew: true,
    });
  });

  it('resolves synthesized Generic items across rail example, unsaved/saved catalog types, renames, and ownerSection disambiguation', async () => {
    const rail = await loadExampleFolder();
    expect(rail.problems).toEqual([]);
    const folderRef: FolderRef = { kind: 'directory', name: 'rail-32plane-512su-8x100g' };
    useAppStore.setState({ project: rail.project, file: folderRef, folder: rail.folder, savedProject: rail.project });

    expect(selectItemSource(useAppStore.getState(), 'devices', 'gpu-tray-1ru-lc-4x800g')).toBe('devices/default.json');
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('gpu-tray-1ru-lc-4x800g'))).toBe(
      'devices/default.json',
    );
    expect(selectItemSource(useAppStore.getState(), 'optics', 'osfp-800g-2xdr4')).toBe('optics/default.json');
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('osfp-800g-2xdr4'))).toBe(
      'optics/default.json',
    );
    expect(selectItemSource(useAppStore.getState(), 'cables', 'cat6a')).toBe('cables/default.json');
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('cat6a'))).toBe('cables/default.json');
    expect(selectItemSource(useAppStore.getState(), 'rack_frames', 'mgx-48ru')).toBe('rack_frames/default.json');
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId('mgx-48ru'))).toBe(
      'rack_frames/default.json',
    );

    const sharedId = BUILTIN_CATALOG.racks[0]!.id;
    const devSameId = { ...newDevice(sharedId), name: 'Same-ID Dev' };
    const sharedLoaded = await loadProjectFolder(
      createRawDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Shared ID Folder',
          devices: [{ schema: SECTION_SCHEMAS.devices, path: 'devices/*.json' }],
        }),
        'devices/custom.json': jsonText([serializeFolderItem('devices', devSameId)]),
      }),
    );
    expect(sharedLoaded.problems).toEqual([]);
    useAppStore.setState({
      project: sharedLoaded.project,
      file: folderRef,
      folder: sharedLoaded.folder,
      savedProject: sharedLoaded.project,
    });
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(sharedId), undefined, 'rack_frames')).toBe(
      'Built-in',
    );
    expect(selectItemSource(useAppStore.getState(), 'items', genericVariantId(sharedId), undefined, 'devices')).toBe(
      'devices/custom.json',
    );
  });
});
