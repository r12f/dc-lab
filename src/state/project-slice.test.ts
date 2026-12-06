import { beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { bomToCsv } from '../domain/bom/csv';
import { newPlacement } from '../domain/design/placement';
import { crossEndKey, crossTraces, usedCrossEnds } from '../domain/layout/cross-cables';
import { buildDcBom } from '../domain/layout/metrics';
import type { DcLayout } from '../domain/layout/types';
import type { CableMedia, OpticDefinition } from '../domain/optics/types';
import { newRack } from '../domain/rack/types';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';
import { useAppStore } from './store';

function storeLibrary() {
  return library(useAppStore.getState().project);
}

describe('project-slice catalog deletion cascades', () => {
  beforeEach(() => {
    useAppStore.getState().setProject(project({ name: 'Test Project' }));
  });

  it('prunes placements, cables, cross-rack links, facility links, and child vendor items when deleting a device', () => {
    const store = useAppStore.getState();
    const frame = rackFrame({ id: 'net-42ru' });
    const baseSw = device({
      id: 'sw-400g',
      name: '400G Switch',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 4 })],
    });
    const copyId = 'sw-400g-copy';

    store.upsert('racks', frame);
    store.upsert('devices', structuredClone(baseSw));
    store.upsert('devices', { ...structuredClone(baseSw), id: copyId, name: `${baseSw.name} (copy)` });
    store.upsert('variants', {
      id: `${copyId}-item`,
      name: 'Acme SKU-1',
      target: 'device',
      itemId: copyId,
      vendor: 'Acme',
      model: 'SKU-1',
      properties: {},
    });
    store.upsert('variants', {
      id: `${copyId}--generic`,
      name: `${baseSw.name} (copy)`,
      target: 'device',
      itemId: copyId,
      vendor: 'Generic',
      model: `${baseSw.name} (copy)`,
      properties: {},
    });

    const customRack = rackDesign({
      id: 'custom-rack',
      name: 'Custom Rack',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', copyId, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw2', baseSw.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }),
      ],
      cables: [
        {
          id: 'inrack-1',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ placementId: 'sw1', portRef: 'qsfpdd/2' }],
          to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }],
          route: 'left',
          quantity: 1,
        },
      ],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      bomItems: { [copyId]: `${copyId}-item` },
    });

    const peerRack = rackDesign({
      id: 'peer-rack',
      name: 'Peer Rack',
      templateId: frame.id,
      placements: [newPlacement('sw1', baseSw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [
        { placementId: 'sw1', portRef: 'qsfpdd/1' },
        { placementId: 'sw1', portRef: 'qsfpdd/2' },
      ],
    });

    store.upsert('rackDesigns', customRack);
    store.upsert('rackDesigns', peerRack);

    const layout: DcLayout = {
      id: 'dc-1',
      name: 'New DC layout',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 2000, y: 2000, widthMm: 16000, depthMm: 16000 },
          doors: [],
          rows: [
            {
              id: 'r1',
              name: 'Row 1',
              tileCount: 8,
              tileWidthMm: 600,
              tileDepthMm: 1200,
              powerBudgetKw: 200,
              frontFacing: 'east',
            },
          ],
          aisles: [],
          sequence: ['r1'],
          trays: [],
          facilities: [
            { id: 'fac-1', kind: 'cooling', name: 'CDU-1', x: 500, y: 500, widthMm: 1000, depthMm: 1000, deviceId: copyId },
          ],
        },
      ],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'custom-rack', label: 'Row1-01' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'peer-rack', label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
        },
      ],
    };
    store.upsert('layouts', layout);

    let lib = storeLibrary();
    expect(lib.variants.of(copyId).map((v) => `${v.vendor} ${v.model}`)).toEqual([
      `Generic ${baseSw.name} (copy)`,
      'Acme SKU-1',
    ]);

    useAppStore.getState().remove('devices', copyId);

    const after = useAppStore.getState().project;
    lib = storeLibrary();
    const designs = (id: string) => after.rackDesigns.find((d) => d.id === id);
    const updatedCustomRack = designs('custom-rack')!;
    const updatedLayout = after.layouts[0]!;

    expect(updatedCustomRack.placements.map((p) => p.id)).toEqual(['sw2']);
    expect(updatedCustomRack.cables).toEqual([]);
    expect(updatedCustomRack.crossRack).toEqual([]);
    expect(updatedCustomRack.bomItems).toBeUndefined();
    expect(updatedLayout.colos[0]!.facilities[0]!.deviceId).toBeUndefined();

    expect(updatedLayout.crossCables).toEqual([]);
    expect(crossTraces(lib, designs, updatedLayout)).toEqual([]);
    const used = usedCrossEnds(updatedLayout, designs);
    expect(used.has(crossEndKey({ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }))).toBe(false);

    const dcBom = buildDcBom(lib, designs, updatedLayout);
    expect(dcBom.filter((l) => l.key.startsWith('xcable:'))).toEqual([]);
    expect(bomToCsv(dcBom)).not.toContain('400G QSFP-DD AEC');

    expect(after.variants).toEqual([]);
    useAppStore.getState().upsert('devices', { ...structuredClone(baseSw), id: copyId, name: `${baseSw.name} (copy)` });
    lib = storeLibrary();
    expect(lib.variants.of(copyId).map((v) => `${v.vendor} ${v.model}`)).toEqual([
      `Generic ${baseSw.name} (copy)`,
    ]);
  });

  it('cascades child vendor items when deleting custom optics, cables, and rack frames', () => {
    const store = useAppStore.getState();

    const customOptic: OpticDefinition = {
      ...structuredClone(BUILTIN_CATALOG.optics[0]!),
      id: 'optic-custom-1',
      name: 'Custom Optic 1',
    };
    const customCable: CableMedia = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia[0]!),
      id: 'cable-custom-1',
      name: 'Custom Cable 1',
    };
    const customRack = newRack('rack-custom-1');

    store.upsert('optics', customOptic);
    store.upsert('cableMedia', customCable);
    store.upsert('racks', customRack);

    store.upsert('variants', {
      id: 'optic-custom-1-item',
      name: 'Acme OPT-1',
      target: 'optic',
      itemId: 'optic-custom-1',
      vendor: 'Acme',
      model: 'OPT-1',
      properties: {},
    });
    store.upsert('variants', {
      id: 'cable-custom-1-item',
      name: 'Acme CBL-1',
      target: 'cable',
      itemId: 'cable-custom-1',
      vendor: 'Acme',
      model: 'CBL-1',
      properties: {},
    });
    store.upsert('variants', {
      id: 'rack-custom-1-item',
      name: 'Acme RCK-1',
      target: 'rack',
      itemId: 'rack-custom-1',
      vendor: 'Acme',
      model: 'RCK-1',
      properties: {},
    });

    expect(useAppStore.getState().project.variants).toHaveLength(3);

    store.remove('optics', 'optic-custom-1');
    store.remove('cableMedia', 'cable-custom-1');
    store.remove('racks', 'rack-custom-1');

    expect(useAppStore.getState().project.variants).toEqual([]);

    store.upsert('optics', customOptic);
    store.upsert('cableMedia', customCable);
    store.upsert('racks', customRack);
    const lib = storeLibrary();
    expect(lib.variants.of('optic-custom-1')).toHaveLength(1);
    expect(lib.variants.of('cable-custom-1')).toHaveLength(1);
    expect(lib.variants.of('rack-custom-1')).toHaveLength(1);
  });
});
