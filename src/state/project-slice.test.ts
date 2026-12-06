import { beforeEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../catalog';
import { bomToCsv, bomTreeToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree } from '../domain/bom/rack-bom-tree';
import { cableRunItem } from '../domain/design/bom-items';
import { planCable } from '../domain/design/cable-assign';
import { toggleCrossRack } from '../domain/design/cross-rack';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import { newPortGroup, newProfile } from '../domain/device/factory';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { slugify, uniqueId } from '../domain/ids';
import { genericVariantId, type ItemVariant } from '../domain/items/types';
import {
  crossCablePowerByAssignment,
  crossEndKey,
  crossRackLayout,
  crossTraces,
  planCrossCables,
  usedCrossEnds,
} from '../domain/layout/cross-cables';
import { newFacility, newLayout, withColo } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { traceTopology } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { isActiveCable } from '../domain/optics/cable-types';
import { newCable, newOptic } from '../domain/optics/factory';
import type { CableMedia, OpticDefinition } from '../domain/optics/types';
import { newPropertyDef } from '../domain/properties/properties';
import { newRack } from '../domain/rack/types';
import { estimateTopoBom, linkPickKey } from '../domain/topo/bom';
import { setGroupField, setLinkField } from '../domain/topo/edit';
import { SAMPLE_TOPOLOGY } from '../domain/topo/sample';
import { parseVirtual, setTopologyBom, setTopologyName, topologyBom } from '../domain/topo/virtual';
import { computeCablingLayout } from '../features/designer/cabling-view';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';
import { createProjectSlice, type ProjectSlice } from './project-slice';
import { useAppStore } from './store';
import { createUiSlice, type UiSlice } from './ui-slice';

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

describe('ProjectSlice device category normalization', () => {
  it('strips cooling fields on category change and clears incompatible layout facility deviceId', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const customCdu = device({
      id: 'custom-cdu',
      category: 'cdu',
      cooling: { capacityKw: 7, pumpW: 1200 },
    });
    useStore.getState().upsert('devices', customCdu);
    useStore.getState().upsert(
      'layouts',
      withColo(newLayout('l1', 'Layout 1'), {
        facilities: [{ ...newFacility('f1', 'cooling', 0, 0, 'CRAH 1'), deviceId: 'custom-cdu' }],
      }),
    );

    useStore.getState().upsert('devices', { ...customCdu, category: 'switch' });
    const stored = useStore.getState().project.devices.find((d) => d.id === 'custom-cdu')!;
    expect('cooling' in stored).toBe(false);
    expect(useStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.deviceId).toBeUndefined();
  });
});

function createSliceStore() {
  return create<ProjectSlice>()((...a) => createProjectSlice(...a));
}

function libFromSlice(s: ProjectSlice) {
  return library(s.project);
}

describe('projectSlice reconciliation and cleanup', () => {
  it('clears orphaned placement breakoutProfileId when a profile is deleted so re-adding a profile never hijacks placements', () => {
    const store = createSliceStore();
    const baseSw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const pDr8Id = uniqueId('profile', baseSw.breakoutProfiles.map((p) => p.id));
    expect(pDr8Id).toBe('profile');
    const pDr8 = { ...newProfile(pDr8Id, 'New profile'), groupDefaults: { osfp: { reach: 'DR8' } } };
    store.getState().upsert('devices', { ...structuredClone(baseSw), breakoutProfiles: [...baseSw.breakoutProfiles, pDr8] });

    const design = rackDesign({
      id: 'rack-1',
      templateId: 'network-42ru-600',
      placements: [{ ...newPlacement('sw1', baseSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), breakoutProfileId: pDr8Id }],
    });
    store.getState().upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall 1'));
    store.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row 1 #1' }],
    });

    let lib = libFromSlice(store.getState());
    expect(buildRackBom(lib, store.getState().project.rackDesigns[0]!).find((l) => l.category === 'Optic')?.qty).toBe(8);
    expect(
      buildDcBom(lib, (id) => store.getState().project.rackDesigns.find((d) => d.id === id), store.getState().project.layouts[0]!).find(
        (l) => l.category === 'Optic',
      )?.qty,
    ).toBe(8);

    store.getState().update('devices', baseSw.id, (dev) => ({ ...dev, breakoutProfiles: baseSw.breakoutProfiles }));
    expect(store.getState().project.rackDesigns[0]!.placements[0]!.breakoutProfileId).toBeUndefined();

    const pSr4Id = uniqueId('profile', baseSw.breakoutProfiles.map((p) => p.id));
    expect(pSr4Id).toBe('profile');
    const pSr4 = { ...newProfile(pSr4Id, 'New profile'), groupDefaults: { osfp: { reach: '2xSR4' } } };
    store.getState().update('devices', baseSw.id, (dev) => ({ ...dev, breakoutProfiles: [...baseSw.breakoutProfiles, pSr4] }));

    lib = libFromSlice(store.getState());
    const afterDesign = store.getState().project.rackDesigns[0]!;
    expect(afterDesign.placements[0]!.breakoutProfileId).toBeUndefined();
    expect(buildRackBom(lib, afterDesign).filter((l) => l.category === 'Optic')).toEqual([]);
    expect(bomTreeToCsv(buildRackBomTree(lib, afterDesign)!)).not.toContain('2xSR4');
    expect(
      buildDcBom(lib, (id) => store.getState().project.rackDesigns.find((d) => d.id === id), store.getState().project.layouts[0]!).filter(
        (l) => l.category === 'Optic',
      ),
    ).toEqual([]);
  });

  it('prunes stale placement portSettings, groupSettings, and device profile overrides when ports shrink or groups are removed', () => {
    const store = createSliceStore();
    const customSw = device({
      id: 'custom-sw',
      ports: [
        portGroup({ id: 'data', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: { data: { reach: 'DR8' }, mgmt: { mode: '1x1G' } },
          overrides: { 'data/1': { reach: '2xSR4' }, 'data/8': { reach: '2xSR4' }, 'mgmt/1': { mode: '1x1G' } },
        },
        { id: 'temp', name: 'Temp', groupDefaults: {}, overrides: {} },
      ],
    });
    store.getState().upsert('devices', customSw);

    const design = rackDesign({
      id: 'rack-2',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'temp',
          groupSettings: { data: { reach: 'DR8' }, mgmt: { mode: '1x1G' } },
          portSettings: { 'data/1': { reach: '2xFR4' }, 'data/8': { reach: '2xSR4' }, 'mgmt/1': { mode: '1x1G' } },
        },
      ],
    });
    store.getState().upsert('rackDesigns', design);

    store.getState().update('devices', customSw.id, (dev) => ({
      ...dev,
      ports: dev.ports.filter((g) => g.id !== 'mgmt').map((g) => (g.id === 'data' ? { ...g, count: 4 } : g)),
      breakoutProfiles: dev.breakoutProfiles.filter((bp) => bp.id !== 'temp'),
    }));

    const savedDev = store.getState().project.devices[0]!;
    expect(savedDev.breakoutProfiles[0]!.groupDefaults).toEqual({ data: { reach: 'DR8' } });
    expect(savedDev.breakoutProfiles[0]!.overrides).toEqual({ 'data/1': { reach: '2xSR4' } });

    const savedPlacement = store.getState().project.rackDesigns[0]!.placements[0]!;
    expect(savedPlacement.breakoutProfileId).toBeUndefined();
    expect(savedPlacement.groupSettings).toEqual({ data: { reach: 'DR8' } });
    expect(savedPlacement.portSettings).toEqual({ 'data/1': { reach: '2xFR4' } });

    store.getState().update('devices', customSw.id, (dev) => ({
      ...dev,
      ports: dev.ports.map((g) => (g.id === 'data' ? { ...g, count: 8 } : g)),
    }));
    const regrownBom = buildRackBom(libFromSlice(store.getState()), store.getState().project.rackDesigns[0]!);
    expect(regrownBom.filter((l) => l.category === 'Optic').map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['osfp-800g-2xfr4', 1],
      ['osfp-800g-dr8', 7],
    ]);
  });

  it('scrubs dangling vendor variant references on remove and setProject so recycled IDs never hijack BOMs', () => {
    const store = createSliceStore();
    const sw = device({
      id: 'sw-osfp',
      power: { typicalW: 1600, maxW: 2000 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const srv = device({
      id: 'srv-osfp',
      category: 'server',
      ports: [portGroup({ id: 'nic', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const floorPdu = device({
      id: 'dc-pdu-floor',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 300000 },
    });
    store.getState().setProject(project({ devices: [sw, srv, floorPdu] }));

    const topoYaml = setLinkField(
      setGroupField(setGroupField(SAMPLE_TOPOLOGY, 'server', ['device_type'], srv.id), 't0', ['device_type'], sw.id),
      0,
      ['cable'],
      'dac-800g',
    );

    const swItemId = uniqueId(slugify(`${sw.id}-item`), libFromSlice(store.getState()).variants.ids());
    store.getState().upsert('variants', {
      id: swItemId,
      name: 'VendorA SW-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'VendorA',
      model: 'SW-100',
      specs: { typicalW: 2500, maxW: 3000 },
      properties: {},
    });
    const dacItemId = uniqueId(slugify('dac-800g-item'), libFromSlice(store.getState()).variants.ids());
    store.getState().upsert('variants', {
      id: dacItemId,
      name: 'VendorA DAC-100',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'VendorA',
      model: 'DAC-100',
      properties: {},
    });
    const pduItemId = uniqueId(slugify(`${floorPdu.id}-item`), libFromSlice(store.getState()).variants.ids());
    store.getState().upsert('variants', {
      id: pduItemId,
      name: 'VendorA FPDU-100',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'VendorA',
      model: 'FPDU-100',
      specs: { typicalW: 800, maxW: 1000 },
      properties: {},
    });

    store.getState().upsert(
      'rackDesigns',
      rackDesign({
        id: 'r1',
        templateId: 'network-48ru-600',
        placements: [
          newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          newPlacement('p2', sw.id, 'SW2', { kind: 'rack', position: 5, face: 'front' }),
        ],
        cables: [
          {
            id: 'c1',
            from: [{ placementId: 'p1', portRef: 'osfp/1' }],
            to: [{ placementId: 'p2', portRef: 'osfp/1' }],
            route: 'left',
            mediaId: 'dac-800g',
            lengthM: 2,
            quantity: 1,
            itemId: dacItemId,
          },
        ],
        bomItems: { [sw.id]: swItemId },
        bomSiAdjustable: { [`dac-800g@2#${dacItemId}`]: true },
      }),
    );
    store.getState().upsert('layouts', {
      ...withColo(newLayout('l1', 'Hall 1'), {
        facilities: [{ ...newFacility('f1', 'pdu', 0, 0, 'PDU 1'), deviceId: floorPdu.id }],
      }),
      bomItems: { [floorPdu.id]: pduItemId },
    });
    store.getState().upsert('topologies', {
      id: 't1',
      source: setTopologyBom(setTopologyName(topoYaml, 'Cluster 1'), {
        items: { [sw.id]: swItemId, [linkPickKey('server-t0')]: dacItemId },
      }),
    });

    expect(computeRackMetrics(libFromSlice(store.getState()), store.getState().project.rackDesigns[0]!).typicalW).toBe(5000);

    store.getState().remove('variants', swItemId);
    store.getState().remove('variants', dacItemId);
    store.getState().remove('variants', pduItemId);

    const afterDelete = store.getState().project;
    expect(afterDelete.rackDesigns[0]!.bomItems).toBeUndefined();
    expect(afterDelete.rackDesigns[0]!.cables[0]!.itemId).toBeUndefined();
    expect('itemId' in afterDelete.rackDesigns[0]!.cables[0]!).toBe(false);
    expect(afterDelete.rackDesigns[0]!.bomSiAdjustable).toBeUndefined();
    expect(afterDelete.layouts[0]!.bomItems).toBeUndefined();
    expect(topologyBom(afterDelete.topologies[0]!.source)).toBeUndefined();
    expect(computeRackMetrics(libFromSlice(store.getState()), afterDelete.rackDesigns[0]!).typicalW).toBe(3200);

    store.getState().upsert('variants', {
      id: swItemId,
      name: 'VendorB SW-900',
      target: 'device',
      itemId: sw.id,
      vendor: 'VendorB',
      model: 'SW-900',
      specs: { typicalW: 900, maxW: 1100 },
      properties: {},
    });
    store.getState().upsert('variants', {
      id: dacItemId,
      name: 'VendorB DAC-900',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'VendorB',
      model: 'DAC-900',
      properties: {},
    });
    store.getState().upsert('variants', {
      id: pduItemId,
      name: 'VendorB FPDU-900',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'VendorB',
      model: 'FPDU-900',
      specs: { typicalW: 100, maxW: 200 },
      properties: {},
    });

    const finalLib = libFromSlice(store.getState());
    const finalProj = store.getState().project;
    expect(computeRackMetrics(finalLib, finalProj.rackDesigns[0]!).typicalW).toBe(3200);
    expect(buildRackBom(finalLib, finalProj.rackDesigns[0]!).find((l) => l.itemTypeId === sw.id)!.vendorModel).toContain('Generic');
    expect(cableRunItem(finalLib, finalProj.rackDesigns[0]!, finalProj.rackDesigns[0]!.cables[0]!, 2).fixed).toBe(false);
    expect(buildDcBom(finalLib, () => undefined, finalProj.layouts[0]!).find((l) => l.itemTypeId === floorPdu.id)!.vendorModel).toContain('Generic');
    expect(computeDcMetrics(finalLib, () => undefined, finalProj.layouts[0]!).typicalW).toBe(0);

    const topoBom = estimateTopoBom(
      finalLib,
      parseVirtual(finalProj.topologies[0]!.source, finalProj.topologies[0]!.id),
      topologyBom(finalProj.topologies[0]!.source) ?? {},
    );
    expect(topoBom.lines.find((l) => l.itemTypeId === sw.id)!.vendorModel).toContain('Generic');
    expect(topoBom.cableBom[0]!.vendorModel).toContain('Generic');

    store.getState().setProject(
      project({
        name: 'Loaded Project',
        devices: [sw, srv],
        rackDesigns: [
          rackDesign({
            id: 'r1',
            templateId: 'network-48ru-600',
            placements: [newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
            bomItems: { [sw.id]: `${sw.id}-item` },
          }),
        ],
        topologies: [
          { id: 't1', source: setTopologyBom(setTopologyName(topoYaml, 'Topo 1'), { items: { [sw.id]: `${sw.id}-item` } }) },
        ],
      }),
    );
    expect(store.getState().project.rackDesigns[0]!.bomItems).toBeUndefined();
    expect(topologyBom(store.getState().project.topologies[0]!.source)).toBeUndefined();
  });

  it('reconciles rackDesigns, layouts, and variants when reverting device ports/modes or shadowed built-in optics and cables', () => {
    const store = createSliceStore();
    const baseSw = device({
      id: 'sw-qsfpdd',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '2x200G'] })],
    });
    const extraGroup = { ...newPortGroup('ports'), formFactor: 'QSFP28' as const, speedGbps: 100, lanes: 4, count: 4 };
    const extendedSw = {
      ...structuredClone(baseSw),
      ports: [
        ...structuredClone(baseSw.ports).map((g) => (g.id === 'qsfpdd' ? { ...g, breakoutModes: [...g.breakoutModes, '16x25G'] } : g)),
        extraGroup,
      ],
      breakoutProfiles: [...structuredClone(baseSw.breakoutProfiles), newProfile('profile', 'New profile')],
    };
    store.getState().upsert('devices', extendedSw);

    const design = rackDesign({
      id: 'rack-1',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('sw1', baseSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'profile',
          groupSettings: { ports: { reach: 'AOC' }, qsfpdd: { mode: '16x25G' } },
          portSettings: { 'ports/1': { reach: 'AOC' }, 'qsfpdd/1': { mode: '16x25G' } },
        },
        {
          ...newPlacement('sw2', baseSw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '2x200G' } },
        },
      ],
      cables: [
        { id: 'c1', mediaId: 'aoc-100g', from: [{ placementId: 'sw1', portRef: 'ports/1' }], to: [{ placementId: 'sw2', portRef: 'ports/1' }], route: 'left', quantity: 1 },
      ],
      crossRack: [{ placementId: 'sw1', portRef: 'ports/2' }],
    });
    store.getState().upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall'));
    store.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [
        { id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row 1 #1' },
        { id: 'a2', rowId: rowAdded.id!, startTile: 1, designId: design.id, label: 'Row 1 #2' },
      ],
      crossCables: [
        { id: 'xc1', mediaId: 'aoc-100g', from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'ports/2' }], to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'ports/2' }] },
      ],
    });

    expect(designIssues(libFromSlice(store.getState()), store.getState().project.rackDesigns[0]!).count).toBe(0);
    store.getState().upsert('devices', structuredClone(baseSw));

    const lib = libFromSlice(store.getState());
    const revertedDesign = store.getState().project.rackDesigns[0]!;
    const revertedLayout = store.getState().project.layouts[0]!;
    expect(designIssues(lib, revertedDesign).count).toBe(0);
    expect(revertedDesign.cables).toEqual([]);
    expect(revertedDesign.crossRack).toEqual([]);
    expect(revertedDesign.placements[0]!.breakoutProfileId).toBeUndefined();
    expect(revertedDesign.placements[0]!.groupSettings).toEqual({});
    expect(revertedDesign.placements[0]!.portSettings).toEqual({});
    expect(revertedDesign.placements[1]!.groupSettings).toEqual({ qsfpdd: { mode: '2x200G' } });
    expect(revertedLayout.crossCables ?? []).toEqual([]);
    expect(bomTreeToCsv(buildRackBomTree(lib, revertedDesign)!)).not.toContain('100G QSFP28 AOC');

    const store2 = createSliceStore();
    const swOsfp = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 })],
    });
    store2.getState().upsert('devices', swOsfp);
    const opticId = 'osfp-800g-dr8-ihs';
    const builtinOptic = BUILTIN_CATALOG.optics.find((o) => o.id === opticId)!;
    store2.getState().upsert('optics', { ...structuredClone(builtinOptic), fiberConnector: '2x MPO-12' });

    const cableId = 'mpo12-smf';
    const builtinCable = BUILTIN_CATALOG.cableMedia.find((c) => c.id === cableId)!;
    store2.getState().upsert('cableMedia', { ...structuredClone(builtinCable), type: 'aoc', powerWPerEnd: 8 });
    store2.getState().upsert('variants', {
      id: 'var-mpo12-custom',
      name: 'VendorA ACM-MPO12',
      target: 'cable',
      itemId: cableId,
      vendor: 'VendorA',
      model: 'ACM-MPO12',
      specs: { typicalW: 12 },
      properties: {},
    });

    const d2 = rackDesign({
      id: 'rack-2',
      templateId: 'network-42ru-600',
      placements: [{ ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'osfp/1': { reach: 'DR8', opticId } } }],
      crossRack: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/1', connector: 2 }],
    });
    store2.getState().upsert('rackDesigns', d2);
    const row2 = addRowAfter(newLayout('dc-2', 'Hall 2'));
    store2.getState().upsert('layouts', {
      ...row2.layout,
      assignments: [
        { id: 'a1', rowId: row2.id!, startTile: 0, designId: d2.id, label: 'Row 1 #1' },
        { id: 'a2', rowId: row2.id!, startTile: 1, designId: d2.id, label: 'Row 1 #2' },
      ],
      crossCables: [
        { id: 'xc-mpo12', mediaId: cableId, from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }], to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }] },
      ],
    });

    store2.getState().remove('cableMedia', cableId);
    expect(store2.getState().project.variants[0]!.specs).toBeUndefined();

    store2.getState().remove('optics', opticId);
    expect(store2.getState().project.rackDesigns[0]!.crossRack).toEqual([{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }]);
    expect(store2.getState().project.layouts[0]!.crossCables ?? []).toEqual([]);
  });

  it('migrates cross-rack marks, blocks in-rack cabling, and prunes incompatible cross-rack cables after Module Type changes', () => {
    const store = createSliceStore();
    const swQsfpdd = device({
      id: 'sw-qsfpdd',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8 })],
    });
    const initLib = library({ devices: [swQsfpdd] });

    const torRack = rackDesign({
      id: 'tor-rack',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw2', swQsfpdd.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }),
      ],
    });
    torRack.crossRack = toggleCrossRack(torRack, [{ placementId: 'sw1', portRef: 'qsfpdd/2' }], initLib).crossRack;

    const peerRack = rackDesign({
      id: 'peer-rack',
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
    });
    peerRack.crossRack = toggleCrossRack(peerRack, [{ placementId: 'sw1', portRef: 'qsfpdd/1' }], initLib).crossRack;

    const rowAdded = addRowAfter(newLayout('dc-layout', 'Hall'));
    const baseLayout: DcLayout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'r1', rowId: rowAdded.id!, startTile: 0, designId: torRack.id, label: 'Row1-01' },
        { id: 'r2', rowId: rowAdded.id!, startTile: 1, designId: peerRack.id, label: 'Row1-02' },
      ],
    };
    const initLookup = (id: string) => ({ 'tor-rack': torRack, 'peer-rack': peerRack } as Record<string, RackDesign>)[id];
    const xPlan = planCrossCables(
      initLib,
      initLookup,
      baseLayout,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/2' }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      'aec-400g-qsfpdd',
    );
    expect(xPlan.error).toBeUndefined();

    store.getState().setProject(
      project({
        devices: [swQsfpdd],
        rackDesigns: [torRack, peerRack],
        layouts: [{ ...baseLayout, crossCables: [{ id: 'xc-1', ...xPlan.cables[0]! }] }],
      }),
    );

    store.getState().update('rackDesigns', 'tor-rack', (d) => ({
      ...d,
      placements: d.placements.map((p) => ({ ...p, groupSettings: { ...p.groupSettings, qsfpdd: { reach: 'FR4' } } })),
    }));

    const lib = libFromSlice(store.getState());
    const updatedTor = store.getState().project.rackDesigns.find((d) => d.id === 'tor-rack')!;
    const updatedLayout = store.getState().project.layouts[0]!;
    const lookup = (id: string) => store.getState().project.rackDesigns.find((d) => d.id === id);

    expect(updatedTor.crossRack).toEqual([{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }]);
    expect(computeCablingLayout(lib, updatedTor, ['front', 'rear']).cross.has('sw1|qsfpdd/2|1')).toBe(true);
    expect(crossRackLayout(lib, updatedTor)[0]?.faces[0]?.groups[0]?.ports.get(2)).toEqual([1]);

    expect(
      planCable(lib, updatedTor, [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }], [{ placementId: 'sw2', portRef: 'qsfpdd/2', connector: 1 }], 'lc-smf', 'auto').error,
    ).toBe('qsfpdd/2.1 is a cross-rack port');

    expect(updatedLayout.crossCables).toEqual([]);
    const dcBom = buildDcBom(lib, lookup, updatedLayout);
    expect(dcBom.find((l) => l.itemTypeId === 'qsfpdd-400g-fr4')?.qty).toBe(16);
    expect(dcBom.some((l) => l.itemTypeId === 'aec-400g-qsfpdd')).toBe(false);
    expect(crossCablePowerByAssignment(lib, lookup, updatedLayout).size).toBe(0);
    expect(traceTopology(lib, lookup, updatedLayout, { assignmentId: 'r1' }).links).toEqual([]);

    const unmarked = toggleCrossRack(updatedTor, [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }], lib);
    const allowed = planCable(
      lib,
      { ...updatedTor, crossRack: unmarked.crossRack },
      [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }],
      [{ placementId: 'sw2', portRef: 'qsfpdd/2', connector: 1 }],
      'lc-smf',
      'auto',
    );
    expect(allowed.error).toBeUndefined();
    expect(allowed.runs).toHaveLength(1);
  });

  it('prunes vanished-port and vanished-PSU cables on device edits, flags inlet mismatches, and clears all on Busbar + empty ports', () => {
    const store = createSliceStore();
    const customSw = device({
      id: 'new-switch',
      psus: { count: 2, inlet: 'C14', ratedW: 1000 },
      ports: [portGroup({ id: 'data', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const pdu = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
    });
    store.getState().setProject(project({ devices: [customSw, pdu] }));

    const design = rackDesign({
      id: 'rack-1',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', customSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
      cables: [
        { id: 'c-data8', mediaId: 'aec-800g', from: [{ placementId: 'sw2', portRef: 'data/8' }], to: [{ placementId: 'sw1', portRef: 'data/8' }], route: 'left', quantity: 1 },
        { id: 'c-data1', mediaId: 'aec-800g', from: [{ placementId: 'sw2', portRef: 'data/1' }], to: [{ placementId: 'sw1', portRef: 'data/1' }], route: 'left', quantity: 1 },
        { id: 'c-psu1', mediaId: 'power-c13-c14', from: [{ placementId: 'sw2', portRef: 'psu/1' }], to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }], route: 'left', quantity: 1 },
        { id: 'c-psu2', mediaId: 'power-c13-c14', from: [{ placementId: 'sw2', portRef: 'psu/2' }], to: [{ placementId: 'pdu1', portRef: 'bank-a/2' }], route: 'left', quantity: 1 },
      ],
    });
    store.getState().upsert('rackDesigns', design);
    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall 1'));
    store.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row1-01' }],
    });

    expect(designIssues(libFromSlice(store.getState()), store.getState().project.rackDesigns[0]!).count).toBe(0);

    store.getState().upsert('devices', {
      ...customSw,
      psus: { ...customSw.psus!, count: 1, inlet: 'C14' },
      ports: customSw.ports.map((g) => (g.id === 'data' ? { ...g, count: 4 } : g)),
    });
    let updated = store.getState().project.rackDesigns[0]!;
    expect(updated.cables.map((c) => c.id)).toEqual(['c-data1', 'c-psu1']);
    expect(
      planCable(libFromSlice(store.getState()), updated, [{ placementId: 'sw1', portRef: 'psu/1' }], [{ placementId: 'pdu1', portRef: 'bank-a/2' }], 'power-c13-c14', 'left').error,
    ).toBeUndefined();

    store.getState().upsert('devices', {
      ...customSw,
      psus: { ...customSw.psus!, count: 1, inlet: 'C20' },
      ports: customSw.ports.map((g) => (g.id === 'data' ? { ...g, count: 4 } : g)),
    });
    updated = store.getState().project.rackDesigns[0]!;
    expect(designIssues(libFromSlice(store.getState()), updated).cables.get('c-psu1')).toEqual(['A SW2 psu/1 is C20, cable end is C13']);

    store.getState().upsert('devices', { ...customSw, psus: { ...customSw.psus!, count: 2, inlet: 'Busbar' }, ports: [] });
    const finalLib = libFromSlice(store.getState());
    updated = store.getState().project.rackDesigns[0]!;
    expect(updated.cables).toEqual([]);
    expect(buildRackBom(finalLib, updated).filter((l) => l.kind === 'cable')).toEqual([]);
    expect(buildDcBom(finalLib, (id) => (id === updated.id ? updated : undefined), store.getState().project.layouts[0]!).filter((l) => l.kind === 'cable')).toEqual([]);
  });

  it('strips active cable power and child variant typicalW when switching a custom cable from AEC to copper DAC', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const aecCopy: CableMedia = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'aec-800g')!),
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      powerWPerEnd: 10,
    };
    store.getState().upsert('cableMedia', aecCopy);
    store.getState().upsert('variants', {
      id: 'aec-800g-copy-sku',
      name: 'Acme SKU',
      target: 'cable',
      itemId: aecCopy.id,
      vendor: 'Acme',
      model: 'SKU-1',
      specs: { typicalW: 12 },
      properties: {},
    });

    store.getState().upsert('cableMedia', { ...aecCopy, type: 'copper-dac' });

    const savedCable = store.getState().project.cableMedia.find((c) => c.id === aecCopy.id)!;
    const savedVariant = store.getState().project.variants.find((v) => v.id === 'aec-800g-copy-sku')!;
    expect(savedCable.powerWPerEnd).toBeUndefined();
    expect(savedVariant.specs?.typicalW).toBeUndefined();
  });

  it('purges stored values on removePropertyDef and prunes incompatible values on property type or choices changes', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const sw = device({ id: 'sw-800g', name: 'Test 800G Switch', power: { typicalW: 1600, maxW: 2800 } });
    store.getState().setProject(project({ devices: [sw] }));

    const customRack = rackFrame({
      id: 'custom-rack',
      name: 'Custom Rack',
      properties: { 'property-1': 'StaleRackText' },
    });
    store.getState().upsert('racks', customRack);
    store.getState().upsert('variants', {
      id: 'sw-acme',
      name: 'Acme SKU-SW-1',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-SW-1',
      properties: { 'property-1': 'StaleText' },
    });
    store.getState().setBuiltinProperty('network-42ru-600', 'property-1', 'StaleBuiltin');

    store.getState().upsertPropertyDef(newPropertyDef('property-1', 'Property 1', ['device', 'rack']));
    store.getState().removePropertyDef('property-1');
    expect(store.getState().project.variants[0]!.properties).toEqual({});
    expect(store.getState().project.racks[0]!.properties).toBeUndefined();
    expect(store.getState().project.builtinProperties).toEqual({});

    store.getState().upsertPropertyDef({
      id: 'property-1',
      name: 'Property 1',
      appliesTo: ['device', 'rack'],
      type: 'number',
      unit: 'days',
      showInBom: true,
    });

    const p = store.getState().project;
    const lib = library(p);
    const design = rackDesign({
      id: 'd1',
      name: 'New rack design',
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' })],
      bomItems: { [sw.id]: 'sw-acme' },
    });
    const csv = bomTreeToCsv(buildRackBomTree(lib, design)!, p.propertyDefs);
    expect(csv).not.toContain('StaleText');
    expect(csv).toContain('2,Test 800G Switch,Switch,Acme SKU-SW-1,,1,,1600,1600,SW1');

    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1', 'Tier 2'],
      showInBom: true,
    });
    store.getState().upsert('variants', {
      ...store.getState().project.variants[0]!,
      properties: { tier: 'Tier 2' },
    });
    store.getState().upsert('variants', {
      id: 'sw-acme-2',
      name: 'Acme SKU-SW-2',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-SW-2',
      properties: { tier: 'Tier 1' },
    });

    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1'],
      showInBom: true,
    });
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme')!.properties).toEqual({});
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme-2')!.properties).toEqual({ tier: 'Tier 1' });

    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'number',
      showInBom: true,
    });
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme-2')!.properties).toEqual({});
  });

  it('keeps the materialized Generic item model synced on custom device rename and Rack BOM tree CSV export', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const sw = device({ id: 'new-switch', name: 'Initial Switch Name', power: { typicalW: 300, maxW: 500 } });
    const zoneDef = { ...newPropertyDef('property-1', 'Zone', ['device']), showInBom: true };
    store.getState().setProject(
      project({
        devices: [sw],
        propertyDefs: [zoneDef],
        variants: [
          {
            id: genericVariantId(sw.id),
            name: 'Generic Initial Switch Name',
            target: 'device',
            itemId: sw.id,
            vendor: 'Generic',
            model: 'Initial Switch Name',
            properties: { 'property-1': 'Hall-A' },
          },
        ],
      }),
    );

    store.getState().upsert('devices', { ...sw, name: 'Acme Edge Switch' });
    const updatedProject = store.getState().project;
    const updatedLib = library(updatedProject);
    const syncedGeneric = updatedLib.variants.defaultOf(sw.id)!;
    expect(syncedGeneric.vendor).toBe('Generic');
    expect(syncedGeneric.model).toBe('Acme Edge Switch');

    const design = rackDesign({
      id: 'd1',
      name: 'Edge Rack',
      templateId: BUILTIN_CATALOG.racks[0]!.id,
      placements: [newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const csv = bomTreeToCsv(buildRackBomTree(updatedLib, design)!, updatedProject.propertyDefs);
    expect(csv).toContain('2,Acme Edge Switch,Switch,Generic Acme Edge Switch,Hall-A,1,,300,300,SW1');
  });

  it('clears stored custom property values for unchecked targets across Generic variants, vendor SKUs, racks, and builtinProperties with atomic Undo/Redo', () => {
    const store = createSliceStore();
    const sw = device({ id: 'new-switch', name: 'Fabric Switch', category: 'switch' });
    const customRack = {
      ...structuredClone(BUILTIN_CATALOG.racks[0]!),
      id: 'new-rack',
      name: 'Liquid Rack',
      properties: { 'property-1': 'LegacyRackProp' },
    };
    const customOptic = { ...structuredClone(BUILTIN_CATALOG.optics[0]!), id: 'new-optic', name: '800G Optic' };
    const activeCable = BUILTIN_CATALOG.cableMedia.find((c) => isActiveCable(c.type)) ?? BUILTIN_CATALOG.cableMedia[0]!;
    const customCable = { ...structuredClone(activeCable), id: 'new-cable', name: '800G Active Cable' };

    store.getState().upsert('devices', sw);
    store.getState().upsert('racks', customRack);
    store.getState().upsert('optics', customOptic);
    store.getState().upsert('cableMedia', customCable);
    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    });

    const seedVariants: ItemVariant[] = [
      { id: genericVariantId('new-switch'), name: 'Generic Fabric Switch', target: 'device', itemId: 'new-switch', vendor: 'Generic', model: 'Fabric Switch', properties: { 'property-1': 'DevGeneric' } },
      { id: 'dev-sku-1', name: 'VendorA SW-1', target: 'device', itemId: 'new-switch', vendor: 'VendorA', model: 'SW-1', properties: { 'property-1': 'DevSku' } },
      { id: genericVariantId('new-rack'), name: 'Generic Liquid Rack', target: 'rack', itemId: 'new-rack', vendor: 'Generic', model: 'Liquid Rack', properties: { 'property-1': 'Primary' } },
      { id: 'rack-sku-1', name: 'VendorA RK-1', target: 'rack', itemId: 'new-rack', vendor: 'VendorA', model: 'RK-1', properties: { 'property-1': 'RackSku' } },
      { id: genericVariantId('new-optic'), name: 'Generic 800G Optic', target: 'optic', itemId: 'new-optic', vendor: 'Generic', model: '800G Optic', properties: { 'property-1': 'OpticGeneric' } },
      { id: 'optic-sku-1', name: 'VendorA OP-1', target: 'optic', itemId: 'new-optic', vendor: 'VendorA', model: 'OP-1', properties: { 'property-1': 'OpticSku' } },
      { id: genericVariantId('new-cable'), name: 'Generic 800G Active Cable', target: 'cable', itemId: 'new-cable', vendor: 'Generic', model: '800G Active Cable', properties: { 'property-1': 'CableGeneric' } },
      { id: 'cable-sku-1', name: 'VendorA CB-1', target: 'cable', itemId: 'new-cable', vendor: 'VendorA', model: 'CB-1', properties: { 'property-1': 'CableSku' } },
    ];
    for (const v of seedVariants) store.getState().upsert('variants', v);

    const builtinDevId = 'builtin-dev-prop-test';
    const builtinRackId = BUILTIN_CATALOG.racks[0]!.id;
    const builtinOpticId = BUILTIN_CATALOG.optics[0]!.id;
    const builtinCableId = BUILTIN_CATALOG.cableMedia[0]!.id;

    store.getState().setBuiltinProperty(genericVariantId(builtinDevId), 'property-1', 'BuiltinDev');
    store.getState().setBuiltinProperty(genericVariantId(builtinRackId), 'property-1', 'BuiltinRack');
    store.getState().setBuiltinProperty(builtinRackId, 'property-1', 'LegacyBuiltinRack');
    store.getState().setBuiltinProperty(genericVariantId(builtinOpticId), 'property-1', 'BuiltinOptic');
    store.getState().setBuiltinProperty(genericVariantId(builtinCableId), 'property-1', 'BuiltinCable');

    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'optic', 'cable']),
      showInBom: true,
    });
    let p = store.getState().project;
    expect(p.racks.find((r) => r.id === 'new-rack')!.properties).toBeUndefined();
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();
    expect(p.builtinProperties[builtinRackId]).toBeUndefined();

    expect(p.variants.find((v) => v.id === genericVariantId('new-switch'))!.properties).toEqual({ 'property-1': 'DevGeneric' });
    expect(p.variants.find((v) => v.id === 'dev-sku-1')!.properties).toEqual({ 'property-1': 'DevSku' });
    expect(p.variants.find((v) => v.id === genericVariantId('new-optic'))!.properties).toEqual({ 'property-1': 'OpticGeneric' });
    expect(p.variants.find((v) => v.id === 'optic-sku-1')!.properties).toEqual({ 'property-1': 'OpticSku' });
    expect(p.variants.find((v) => v.id === genericVariantId('new-cable'))!.properties).toEqual({ 'property-1': 'CableGeneric' });
    expect(p.variants.find((v) => v.id === 'cable-sku-1')!.properties).toEqual({ 'property-1': 'CableSku' });
    expect(p.builtinProperties[genericVariantId(builtinDevId)]).toEqual({ 'property-1': 'BuiltinDev' });
    expect(p.builtinProperties[genericVariantId(builtinOpticId)]).toEqual({ 'property-1': 'BuiltinOptic' });
    expect(p.builtinProperties[genericVariantId(builtinCableId)]).toEqual({ 'property-1': 'BuiltinCable' });

    store.getState().undo();
    p = store.getState().project;
    expect(p.propertyDefs[0]!.appliesTo).toEqual(['device', 'rack', 'optic', 'cable']);
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({ 'property-1': 'Primary' });
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({ 'property-1': 'RackSku' });
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toEqual({ 'property-1': 'BuiltinRack' });

    store.getState().redo();
    p = store.getState().project;
    expect(p.propertyDefs[0]!.appliesTo).toEqual(['device', 'optic', 'cable']);
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();

    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    });
    p = store.getState().project;
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();

    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device']),
      showInBom: true,
    });
    p = store.getState().project;
    expect(p.variants.find((v) => v.id === genericVariantId('new-optic'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'optic-sku-1')!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === genericVariantId('new-cable'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'cable-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties).toEqual({ [genericVariantId(builtinDevId)]: { 'property-1': 'BuiltinDev' } });

    store.getState().upsertPropertyDef({ ...newPropertyDef('property-1', 'Coolant Loop', []), showInBom: true });
    p = store.getState().project;
    expect(p.variants.every((v) => Object.keys(v.properties ?? {}).length === 0)).toBe(true);
    expect(p.builtinProperties).toEqual({});
  });
});

describe('deleted optic/cable profile cleanup and store-level undo groups', () => {
  it('scrubs deleted opticId and cableId from device BreakoutProfiles on delete and setProject so recreated IDs never hijack ports', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const currentLib = () => library(useStore.getState().project);

    const firstOpticId = uniqueId(slugify('new-optic'), currentLib().optics.ids());
    expect(firstOpticId).toBe('new-optic');
    useStore.getState().upsert('optics', {
      ...newOptic(firstOpticId, 'module'),
      name: 'Acme 800G OSFP DR8',
      heatSink: 'IHS',
      powerW: 25,
    });

    const firstCableId = uniqueId(slugify('new-cable'), currentLib().cableMedia.ids());
    expect(firstCableId).toBe('new-cable');
    useStore.getState().upsert('cableMedia', { ...newCable(firstCableId), name: 'Acme Patch Cord' });

    const osfpSw = device({
      id: 'sw-osfp-64',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
      defaultProfileId: 'default',
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: { osfp: { reach: 'DR8', opticId: firstOpticId } },
          overrides: {
            'osfp/1': { opticId: firstOpticId },
            'osfp/2': { reach: '', opticId: '' },
          },
        },
      ],
    });
    useStore.getState().upsert('devices', osfpSw);

    const customSw = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('custom-sw');
    customSw.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: { data: { reach: 'DR8', opticId: firstOpticId } },
        overrides: { 'data/1': { opticId: firstOpticId } },
      },
    ];
    useStore.getState().upsert('devices', customSw);

    const placedSw = newPlacement('p1', osfpSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    placedSw.portSettings = { 'osfp/3': { cableId: firstCableId } };
    placedSw.groupSettings = { osfp: { cableId: firstCableId } };
    useStore.getState().upsert(
      'rackDesigns',
      rackDesign({ id: 'switch-rack', name: 'Switch Rack', templateId: 'network-42ru-600', placements: [placedSw] }),
    );

    expect(
      buildRackBom(currentLib(), useStore.getState().project.rackDesigns[0]!).find((l) => l.itemTypeId === firstOpticId)
        ?.qty,
    ).toBe(63);

    useStore.getState().remove('optics', firstOpticId);
    useStore.getState().remove('cableMedia', firstCableId);

    const afterDelete = useStore.getState().project;
    const swBp = afterDelete.devices.find((d) => d.id === osfpSw.id)!.breakoutProfiles[0]!;
    expect(swBp.groupDefaults.osfp).toEqual({ reach: 'DR8' });
    expect('opticId' in swBp.groupDefaults.osfp!).toBe(false);
    expect(swBp.overrides['osfp/1']).toBeUndefined();
    expect(swBp.overrides['osfp/2']).toEqual({ reach: '', opticId: '' });

    const customBp = afterDelete.devices.find((d) => d.id === 'custom-sw')!.breakoutProfiles[0]!;
    expect(customBp.groupDefaults.data).toEqual({ reach: 'DR8' });
    expect(customBp.overrides['data/1']).toBeUndefined();
    expect(afterDelete.rackDesigns[0]!.placements[0]!.portSettings).toEqual({});
    expect(afterDelete.rackDesigns[0]!.placements[0]!.groupSettings).toEqual({});

    const recycledOpticId = uniqueId(slugify('new-optic'), currentLib().optics.ids());
    expect(recycledOpticId).toBe('new-optic');
    useStore.getState().upsert('optics', {
      ...newOptic(recycledOpticId, 'module'),
      name: 'Acme Experimental Optic',
      heatSink: 'IHS',
      powerW: 15,
    });

    const finalBom = buildRackBom(currentLib(), useStore.getState().project.rackDesigns[0]!);
    expect(finalBom.find((l) => l.itemTypeId === recycledOpticId)).toBeUndefined();
    expect(finalBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')?.qty).toBe(63);

    useStore.getState().setProject(
      project({
        name: 'Dirty',
        devices: [
          device({
            id: 'sw-dirty',
            ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
            defaultProfileId: 'default',
            breakoutProfiles: [
              {
                id: 'default',
                name: 'Default',
                groupDefaults: { osfp: { reach: 'DR8', opticId: 'new-optic' } },
                overrides: { 'osfp/1': { opticId: 'new-optic' } },
              },
            ],
          }),
        ],
      }),
    );
    const healedBp = useStore.getState().project.devices[0]!.breakoutProfiles[0]!;
    expect(healedBp.groupDefaults.osfp).toEqual({ reach: 'DR8' });
    expect(healedBp.overrides).toEqual({});
  });

  it('supports isolated store-level undo groups without affecting ungrouped direct mutations', () => {
    const useTestStore = create<ProjectSlice & UiSlice>()((...a) => ({
      ...createProjectSlice(...a),
      ...createUiSlice(...a),
    }));
    const sw = device({ id: 'sw-1', name: 'Switch A', power: { typicalW: 300, maxW: 500 } });
    useTestStore.getState().setProject(project({ name: 'P', devices: [sw] }));

    useTestStore.getState().renameProject('P1');
    useTestStore.getState().renameProject('P2');
    expect(useTestStore.getState().past).toHaveLength(2);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.name).toBe('P1');
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.name).toBe('P');

    useTestStore.getState().beginUndoGroup('field-1');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 45, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().endUndoGroup();
    expect(useTestStore.getState().past).toHaveLength(1);
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(300);
    useTestStore.getState().redo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    useTestStore.getState().beginUndoGroup('field-2');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 500, maxW: 500 } });
    useTestStore.getState().remove('devices', sw.id);
    expect(useTestStore.getState().past).toHaveLength(3);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(500);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    useTestStore.getState().beginUndoGroup('field-net-zero');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().remove('devices', sw.id);
    expect(useTestStore.getState().past).toHaveLength(2);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);
    expect(useTestStore.getState().past).toHaveLength(1);

    useTestStore.getState().beginUndoGroup('field-net-zero-undo');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(300);
    expect(useTestStore.getState().past).toHaveLength(0);
  });
});
