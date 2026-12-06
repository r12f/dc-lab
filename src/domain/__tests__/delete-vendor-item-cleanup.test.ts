import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { type Project } from '../project/types';
import { slugify, uniqueId } from '../ids';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { cableRunItem } from '../design/bom-items';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { parseVirtual, setTopologyBom, setTopologyName, topologyBom } from '../topo/virtual';
import { setGroupField, setLinkField } from '../topo/edit';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { estimateTopoBom, linkPickKey } from '../topo/bom';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';

const TOPO_YAML = setLinkField(
  setGroupField(
    setGroupField(SAMPLE_TOPOLOGY, 'server', ['device_type'], 'gpu-tray-1ru-lc-4x800g'),
    't0',
    ['device_type'],
    'switch-64x800g-osfp',
  ),
  0,
  ['cable'],
  'dac-800g',
);

describe('Deleting a vendor Item scrubs itemId and bomItems references across Rack BOM, DC BOM, and Topo BOM', () => {
  it('removes dangling references on remove("variants", id) so re-adding + Item reuses the ID without hijacking BOMs', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    useStore.getState().setProject(emptyProjectWithTestDevices());
    const makeLib = () => new Library(SHIPPED_CATALOG, useStore.getState().project);

    // 1. Add custom vendor items using the exact ID generator as useItemVariants.add
    const swItemId = uniqueId(slugify('switch-64x800g-osfp-item'), makeLib().variants.ids());
    expect(swItemId).toBe('switch-64x800g-osfp-item');
    useStore.getState().upsert('variants', {
      id: swItemId,
      name: 'Acme SW-100',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Acme',
      model: 'SW-100',
      specs: { typicalW: 2500, maxW: 3000 },
      properties: {},
    });

    const dacItemId = uniqueId(slugify('dac-800g-item'), makeLib().variants.ids());
    expect(dacItemId).toBe('dac-800g-item');
    useStore.getState().upsert('variants', {
      id: dacItemId,
      name: 'Acme DAC-100',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'Acme',
      model: 'DAC-100',
      properties: {},
    });

    const pduItemId = uniqueId(slugify('dc-pdu-floor-item'), makeLib().variants.ids());
    useStore.getState().upsert('variants', {
      id: pduItemId,
      name: 'Acme FPDU-100',
      target: 'device',
      itemId: 'dc-pdu-floor',
      vendor: 'Acme',
      model: 'FPDU-100',
      specs: { typicalW: 800, maxW: 1000 },
      properties: {},
    });

    // 2. Wire picks across RackDesign (bomItems, cable.itemId, bomSiAdjustable), DcLayout (bomItems), and Topology (bom.items)
    const design = {
      ...newDesign('r1', 'New rack design', 'network-48ru-600', 'NET'),
      placements: [
        newPlacement('p1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 5, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          from: [{ placementId: 'p1', portRef: 'osfp/1' }],
          to: [{ placementId: 'p2', portRef: 'osfp/1' }],
          route: 'left' as const,
          mediaId: 'dac-800g',
          lengthM: 2,
          quantity: 1,
          itemId: dacItemId,
        },
      ],
      bomItems: { 'switch-64x800g-osfp': swItemId },
      bomSiAdjustable: { [`dac-800g@2#${dacItemId}`]: true },
    };
    useStore.getState().upsert('rackDesigns', design);

    const layout = {
      ...withColo(newLayout('l1', 'Hall 1'), {
        facilities: [{ ...newFacility('f1', 'pdu', 0, 0, 'PDU 1'), deviceId: 'dc-pdu-floor' }],
      }),
      bomItems: { 'dc-pdu-floor': pduItemId },
    };
    useStore.getState().upsert('layouts', layout);

    useStore.getState().upsert('topologies', {
      id: 't1',
      source: setTopologyBom(setTopologyName(TOPO_YAML, 'Cluster 1'), {
        items: {
          'switch-64x800g-osfp': swItemId,
          [linkPickKey('server-t0')]: dacItemId,
        },
      }),
    });

    // Verify Acme items are active (2500 W per switch -> 5000 W across 2 switches)
    expect(computeRackMetrics(makeLib(), useStore.getState().project.rackDesigns[0]).typicalW).toBe(5000);

    // 3. Delete all three vendor Items
    useStore.getState().remove('variants', swItemId);
    useStore.getState().remove('variants', dacItemId);
    useStore.getState().remove('variants', pduItemId);

    const afterDelete = useStore.getState().project;
    expect(afterDelete.rackDesigns[0].bomItems).toBeUndefined();
    expect(afterDelete.rackDesigns[0].cables[0].itemId).toBeUndefined();
    expect('itemId' in afterDelete.rackDesigns[0].cables[0]).toBe(false);
    expect(afterDelete.rackDesigns[0].bomSiAdjustable).toBeUndefined();
    expect(afterDelete.layouts[0].bomItems).toBeUndefined();
    expect(topologyBom(afterDelete.topologies[0].source)).toBeUndefined();

    // Generic fallback: 2 x 1600 W = 3200 W
    expect(computeRackMetrics(makeLib(), afterDelete.rackDesigns[0]).typicalW).toBe(3200);

    // 4. Add unrelated new vendor Items (+ Item) — which receive the exact recycled IDs!
    const nextSwItemId = uniqueId(slugify('switch-64x800g-osfp-item'), makeLib().variants.ids());
    expect(nextSwItemId).toBe(swItemId);
    useStore.getState().upsert('variants', {
      id: nextSwItemId,
      name: 'Beta SW-900',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Beta',
      model: 'SW-900',
      specs: { typicalW: 900, maxW: 1100 },
      properties: {},
    });

    const nextDacItemId = uniqueId(slugify('dac-800g-item'), makeLib().variants.ids());
    expect(nextDacItemId).toBe(dacItemId);
    useStore.getState().upsert('variants', {
      id: nextDacItemId,
      name: 'Beta DAC-900',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'Beta',
      model: 'DAC-900',
      properties: {},
    });

    const nextPduItemId = uniqueId(slugify('dc-pdu-floor-item'), makeLib().variants.ids());
    expect(nextPduItemId).toBe(pduItemId);
    useStore.getState().upsert('variants', {
      id: nextPduItemId,
      name: 'Beta FPDU-900',
      target: 'device',
      itemId: 'dc-pdu-floor',
      vendor: 'Beta',
      model: 'FPDU-900',
      specs: { typicalW: 100, maxW: 200 },
      properties: {},
    });

    // 5. Verify NONE of the BOMs or cable runs were hijacked by Beta SW-900 / DAC-900 / FPDU-900!
    const finalLib = makeLib();
    const finalProj = useStore.getState().project;
    const finalDesign = finalProj.rackDesigns[0];
    expect(computeRackMetrics(finalLib, finalDesign).typicalW).toBe(3200);
    const rackSwBom = buildRackBom(finalLib, finalDesign).find((l) => l.itemTypeId === 'switch-64x800g-osfp')!;
    expect(rackSwBom.vendorModel).toContain('Generic');
    expect(rackSwBom.unitW).toBe(1600);
    expect(cableRunItem(finalLib, finalDesign, finalDesign.cables[0], 2).fixed).toBe(false);

    const dcPduBom = buildDcBom(finalLib, () => undefined, finalProj.layouts[0]).find((l) => l.itemTypeId === 'dc-pdu-floor')!;
    expect(dcPduBom.vendorModel).toContain('Generic');
    expect(computeDcMetrics(finalLib, () => undefined, finalProj.layouts[0]).typicalW).toBe(0);

    const topoBom = estimateTopoBom(
      finalLib,
      parseVirtual(finalProj.topologies[0].source, finalProj.topologies[0].id),
      topologyBom(finalProj.topologies[0].source) ?? {},
    );
    const topoSwLine = topoBom.lines.find((l) => l.itemTypeId === 'switch-64x800g-osfp')!;
    expect(topoSwLine.vendorModel).toContain('Generic');
    expect(topoSwLine.unitW).toBe(1600);
    expect(topoBom.cableBom[0].vendorModel).toContain('Generic');
  });

  it('prunes pre-existing dangling variant IDs on setProject so loaded files cannot hijack future + Item additions', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    useStore.getState().setProject(emptyProjectWithTestDevices());
    const dirtyProject: Project = {
      ...emptyProjectWithTestDevices('Loaded Project'),
      rackDesigns: [
        {
          ...newDesign('r1', 'Rack 1', 'network-48ru-600', 'R1'),
          placements: [newPlacement('p1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
          bomItems: { 'switch-64x800g-osfp': 'switch-64x800g-osfp-item' },
        },
      ],
      topologies: [
        {
          id: 't1',
          source: setTopologyBom(setTopologyName(TOPO_YAML, 'Topo 1'), {
            items: { 'switch-64x800g-osfp': 'switch-64x800g-osfp-item' },
          }),
        },
      ],
    };

    useStore.getState().setProject(dirtyProject);
    expect(useStore.getState().project.rackDesigns[0].bomItems).toBeUndefined();
    expect(topologyBom(useStore.getState().project.topologies[0].source)).toBeUndefined();
  });
});
