import { beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { useAppStore } from '../../state/store';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { newRack } from '../rack/types';
import { buildDcBom } from '../layout/metrics';
import { bomToCsv } from '../bom/csv';
import { crossEndKey, crossTraces, planCrossCables, pruneCrossCables, usedCrossEnds } from '../layout/cross-cables';
import type { DcLayout } from '../layout/types';
import type { CableMedia, OpticDefinition } from '../optics/types';

function makeLib() {
  const { devices, racks, optics, cableMedia, variants, hiddenBuiltins, builtinProperties, builtinProfiles } =
    useAppStore.getState().project;
  return new Library(
    BUILTIN_CATALOG,
    { devices, racks, optics, cableMedia, variants },
    hiddenBuiltins,
    builtinProperties,
    builtinProfiles,
  );
}

describe('Deleting custom catalog items cascades child vendor Items and cleans DC Layout cross-rack cables', () => {
  beforeEach(() => {
    useAppStore.getState().setProject(emptyProject('Test Project'));
  });

  it('prunes placements, cross-rack cables, traces, and child vendor Items when a custom Device is deleted', () => {
    const store = useAppStore.getState();
    const baseSw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-32x400g-qsfpdd')!;
    const copyId = 'switch-32x400g-qsfpdd-copy';

    // 1. Seed base switch + duplicate switch and attach vendor item Acme SKU-1 + a saved generic override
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

    // 2. Create Custom Rack (with custom switch SW1 + peer SW2 + in-rack cable + crossRack mark) and Peer Rack
    const customRack = newDesign('custom-rack', 'Custom Rack', 'network-42ru-600');
    customRack.placements.push(
      newPlacement('sw1', copyId, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      newPlacement('sw2', baseSw.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }),
    );
    customRack.cables.push({
      id: 'inrack-1',
      mediaId: 'aec-400g-qsfpdd',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/2' }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }],
      route: 'left',
      quantity: 1,
    });
    customRack.crossRack = [{ placementId: 'sw1', portRef: 'qsfpdd/1' }];
    customRack.bomItems = { [copyId]: `${copyId}-item` };

    const peerRack = newDesign('peer-rack', 'Peer Rack', 'network-42ru-600');
    peerRack.placements.push(newPlacement('sw1', baseSw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }));
    peerRack.crossRack = [
      { placementId: 'sw1', portRef: 'qsfpdd/1' },
      { placementId: 'sw1', portRef: 'qsfpdd/2' },
    ];

    store.upsert('rackDesigns', customRack);
    store.upsert('rackDesigns', peerRack);

    // 3. Create DC Layout with Row1-01 (Custom Rack) and Row1-02 (Peer Rack) wired via 400G QSFP-DD AEC
    const layout: DcLayout = {
      id: 'dc-1',
      name: 'New DC layout',
      colos: [{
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
      }],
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

    // Sanity check before deletion: 1 cross-rack cable and 2 variants (Generic + Acme SKU-1)
    let lib = makeLib();
    expect(lib.variants.of(copyId).map((v) => `${v.vendor} ${v.model}`)).toEqual([
      `Generic ${baseSw.name} (copy)`,
      'Acme SKU-1',
    ]);

    // 4. Delete custom switch
    useAppStore.getState().remove('devices', copyId);

    const after = useAppStore.getState().project;
    lib = makeLib();
    const designs = (id: string) => after.rackDesigns.find((d) => d.id === id);
    const updatedCustomRack = designs('custom-rack')!;
    const updatedLayout = after.layouts[0];

    // Deleted device placement, in-rack cable, crossRack mark, bomItems pick, and facility deviceId are cleaned
    expect(updatedCustomRack.placements.map((p) => p.id)).toEqual(['sw2']);
    expect(updatedCustomRack.cables).toEqual([]);
    expect(updatedCustomRack.crossRack).toEqual([]);
    expect(updatedCustomRack.bomItems).toBeUndefined();
    expect(updatedLayout.colos[0]!.facilities[0]!.deviceId).toBeUndefined();

    // Cross-rack cable is gone from layout state, floor-plan traces, DC BOM, and CSV; peer port Row1-02 SW1 1 is free
    expect(updatedLayout.crossCables).toEqual([]);
    expect(crossTraces(lib, designs, updatedLayout)).toEqual([]);
    const used = usedCrossEnds(updatedLayout, designs);
    expect(used.has(crossEndKey({ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }))).toBe(false);

    const dcBom = buildDcBom(lib, designs, updatedLayout);
    expect(dcBom.filter((l) => l.key.startsWith('xcable:'))).toEqual([]);
    const csv = bomToCsv(dcBom);
    expect(csv).not.toContain('400G QSFP-DD AEC');

    // Orphaned child vendor items are gone and do not resurrect when re-duplicating with the same ID
    expect(after.variants).toEqual([]);
    useAppStore.getState().upsert('devices', { ...structuredClone(baseSw), id: copyId, name: `${baseSw.name} (copy)` });
    lib = makeLib();
    expect(lib.variants.of(copyId).map((v) => `${v.vendor} ${v.model}`)).toEqual([
      `Generic ${baseSw.name} (copy)`,
    ]);
  });

  it('cascades child vendor Items when deleting custom Optics, Cables, and Rack templates', () => {
    const store = useAppStore.getState();

    const customOptic: OpticDefinition = {
      ...structuredClone(BUILTIN_CATALOG.optics[0]),
      id: 'optic-custom-1',
      name: 'Custom Optic 1',
    };
    const customCable: CableMedia = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia[0]),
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

    // Re-creating each item type with the same ID shows only its synthesized Generic item
    store.upsert('optics', customOptic);
    store.upsert('cableMedia', customCable);
    store.upsert('racks', customRack);
    const lib = makeLib();
    expect(lib.variants.of('optic-custom-1')).toHaveLength(1);
    expect(lib.variants.of('cable-custom-1')).toHaveLength(1);
    expect(lib.variants.of('rack-custom-1')).toHaveLength(1);
  });

  it('defensively prunes cross-rack cables referencing missing deviceId or mediaId in loaded projects', () => {
    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-32x400g-qsfpdd')!;
    const lib = new Library(BUILTIN_CATALOG, { ...emptyProject(), devices: [sw] });
    const d1 = newDesign('d1', 'D1', 'network-42ru-600');
    d1.placements.push(newPlacement('sw1', 'missing-custom-switch', 'SW1', { kind: 'rack', position: 40, face: 'front' }));
    d1.crossRack = [{ placementId: 'sw1', portRef: 'qsfpdd/1' }];

    const d2 = newDesign('d2', 'D2', 'network-42ru-600');
    d2.placements.push(newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }));
    d2.crossRack = [
      { placementId: 'sw1', portRef: 'qsfpdd/1' },
      { placementId: 'sw1', portRef: 'qsfpdd/2' },
    ];

    const d3 = newDesign('d3', 'D3', 'network-42ru-600');
    d3.placements.push(newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }));
    d3.crossRack = [{ placementId: 'sw1', portRef: 'qsfpdd/1' }];

    const designs = (id: string) => ({ d1, d2, d3 }[id]);
    const layout: DcLayout = {
      id: 'dc',
      name: 'DC',
      colos: [{
        id: 'colo-1',
        name: 'C01',
        x: 0,
        y: 0,
        room: { widthMm: 20000, depthMm: 20000 },
        whitespace: { x: 2000, y: 2000, widthMm: 16000, depthMm: 16000 },
        doors: [],
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' }],
        aisles: [],
        sequence: ['r1'],
        trays: [],
        facilities: [],
      }],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'd1', label: 'R1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'd2', label: 'R2' },
        { id: 'a3', rowId: 'r1', startTile: 2, designId: 'd3', label: 'R3' },
      ],
      crossCables: [
        {
          id: 'xc-missing-dev',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
        },
      ],
    };

    expect(pruneCrossCables(designs, layout, lib).crossCables).toEqual([]);
    expect(crossTraces(lib, designs, layout)).toEqual([]);
    expect(buildDcBom(lib, designs, layout).filter((l) => l.key.startsWith('xcable:'))).toEqual([]);

    // Peer port a2 sw1 qsfpdd/1 is no longer blocked and can be re-cabled to a3 sw1 qsfpdd/1
    const plan = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: 'a3', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      'aec-400g-qsfpdd',
    );
    expect(plan.error).toBeUndefined();
    expect(plan.cables).toHaveLength(1);
  });
});
