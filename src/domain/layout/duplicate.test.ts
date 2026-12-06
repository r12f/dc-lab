import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { assignTiles } from './assign';
import { addColo } from './colos';
import { addDoor } from './doors';
import { duplicateElements } from './duplicate';
import { newAisle, newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { floorWarnings } from './floor-plan';
import { infraGroups, infraWarnings } from './infra';
import { addFacilityNear } from './insert';
import { buildDcBomGroups, computeDcMetrics } from './metrics';
import { moveAssignments } from './move';
import { removeLayoutElements } from './remove';
import type { DcLayout, Door, DoorSwing, Wall } from './types';

describe('duplicateElements facility naming and cloning', () => {
  it('increments default and custom facility names sequentially and clones rowIds independently', () => {
    let l = newLayout('dc1', 'Hall 1');
    const p1 = addFacilityNear(l, 'pdu');
    l = p1.layout;
    const p2 = addFacilityNear(l, 'pdu', p1.id);
    l = p2.layout;

    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p1.id ? { ...f, rowIds: ['row1'] } : f)),
    });
    const dupPdu = duplicateElements(l, 'facility', [p1.id]);
    l = dupPdu.layout;
    const p3 = l.colos[0]!.facilities.find((f) => f.id === dupPdu.ids[0])!;
    expect(p3.name).toBe('PDU 3');
    expect(p3.rowIds).toEqual(['row1']);
    expect(p3.rowIds).not.toBe(l.colos[0]!.facilities[0]!.rowIds);

    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p3.id ? { ...f, name: 'North UPS' } : f)),
    });
    const customDup1 = duplicateElements(l, 'facility', [p3.id]);
    const customDup2 = duplicateElements(customDup1.layout, 'facility', [customDup1.ids[0]!]);
    expect(customDup1.layout.colos[0]!.facilities.find((f) => f.id === customDup1.ids[0])?.name).toBe('North UPS 2');
    expect(customDup2.layout.colos[0]!.facilities.find((f) => f.id === customDup2.ids[0])?.name).toBe('North UPS 3');

    const c1 = addFacilityNear(l, 'cooling');
    const dupCooling = duplicateElements(c1.layout, 'facility', [c1.id]);
    expect(
      dupCooling.layout.colos[0]!.facilities.filter((f) => f.kind === 'cooling').map((f) => f.name),
    ).toEqual(['CRAH 1', 'CRAH 2']);
  });
});

function sampleLayout(): DcLayout {
  return {
    ...withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1'), newAisle('a2')],
      sequence: ['a1', 'r1', 'a2'],
      trays: [newTray('t1', 'a1')],
    }),
    assignments: [{ id: 'r', rowId: 'r1', startTile: 2, designId: 'd', label: 'Row1-03' }],
  };
}

describe('duplicate layout elements', () => {
  it('appends a duplicated row at the east end and relabels its racks', () => {
    const { layout, ids } = duplicateElements(sampleLayout(), 'row', ['r1']);
    expect(layout.colos[0]!.sequence).toEqual(['a1', 'r1', 'a2', ids[0]]);
    const copy = layout.colos[0]!.rows.find((r) => r.id === ids[0])!;
    expect(copy.name).toBe('Row 2');
    expect(layout.assignments.filter((a) => a.rowId === copy.id)).toMatchObject([{ startTile: 2, label: 'Row2-03' }]);
    expect(new Set(layout.assignments.map((a) => a.id)).size).toBe(layout.assignments.length);
  });

  it('appends multiple duplicated aisles at the east end in west-to-east order', () => {
    const { layout, ids } = duplicateElements(sampleLayout(), 'aisle', ['a2', 'a1']);
    expect(ids).toHaveLength(2);
    expect(layout.colos[0]!.sequence).toEqual(['a1', 'r1', 'a2', ids[0], ids[1]]);
    expect(layout.colos[0]!.aisles.find((a) => a.id === ids[0])).toMatchObject({
      kind: layout.colos[0]!.aisles.find((a) => a.id === 'a1')!.kind,
    });
  });

  it('moves a duplicated aisle tray to the next aisle without a tray of its kind', () => {
    const { layout, ids } = duplicateElements(sampleLayout(), 'tray', ['t1']);
    expect(layout.colos[0]!.trays.find((t) => t.id === ids[0])!.overId).toBe('a2');
  });

  it('relabels fractional-tile racks, suffixes custom labels uniquely, and remaps intra-row serves', () => {
    const serverDev = device({ id: 'srv-2u', category: 'server', height: { units: 2 }, power: { typicalW: 500, maxW: 800 } });
    const cduDev = device({ id: 'cdu-110', category: 'cdu', height: { units: 48 }, cooling: { capacityKw: 110, pumpW: 0 } });
    const wideFrame = rackFrame({ id: 'wide-900', name: 'Wide Rack 900mm', widthMm: 900, units: 48 });
    const cduFrame = rackFrame({ id: 'cdu-frame', kind: 'cdu', units: 48 });
    const lib = library({ devices: [serverDev, cduDev], racks: [wideFrame, cduFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const widePod = rackDesign({
      id: 'wide-pod',
      name: 'Wide Pod',
      templateId: wideFrame.id,
      placements: [newPlacement('p1', serverDev.id, 'Srv 1', rackAt(1))],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      placements: [newPlacement('c1', cduDev.id, 'CDU 1', rackAt(1))],
    });
    const designs = (id: string) => (id === 'wide-pod' ? widePod : id === 'cdu-sidecar' ? cduSidecar : undefined);

    let l: DcLayout = withColo(newLayout('dc1', 'Pod Hall'), {
      rows: [newRow('row1', 'Row 1')],
      sequence: ['row1'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }, { rowId: 'row1', tile: 1 }], 'wide-pod').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 3 }], 'cdu-sidecar').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 5 }], 'wide-pod').layout;

    const [it1, it2, cdu1, customIt] = l.assignments;
    expect([it1!.startTile, it1!.label]).toEqual([0, 'C01-Row1-01']);
    expect([it2!.startTile, it2!.label]).toEqual([1.5, 'C01-Row1-02']);
    expect([cdu1!.startTile, cdu1!.label]).toEqual([3, 'C01-Row1-04']);

    l = {
      ...l,
      assignments: l.assignments.map((a) => {
        if (a.id === customIt!.id) return { ...a, label: 'TOR-A' };
        if (a.id === cdu1!.id) return { ...a, serves: [it1!.id, it2!.id] };
        return a;
      }),
    };

    const dup = duplicateElements(l, 'row', ['row1']);
    const row2Id = dup.ids[0]!;
    const row2Racks = dup.layout.assignments.filter((a) => a.rowId === row2Id);
    expect(row2Racks.map((a) => [a.startTile, a.label])).toEqual([
      [0, 'C01-Row2-01'],
      [1.5, 'C01-Row2-02'],
      [3, 'C01-Row2-04'],
      [5, 'TOR-A 2'],
    ]);

    const [r2It1, r2It2, r2Cdu, r2Custom] = row2Racks;
    expect(r2Cdu!.serves).toEqual([r2It1!.id, r2It2!.id]);
    const groups = infraGroups(lib, designs, dup.layout, 'cdu');
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => ({ infra: g.infraIds, it: g.itIds }))).toEqual([
      { infra: [cdu1!.id], it: [it1!.id, it2!.id] },
      { infra: [r2Cdu!.id], it: [r2It1!.id, r2It2!.id] },
    ]);
    expect(infraWarnings(lib, designs, dup.layout)).toEqual([]);

    const moved = moveAssignments(lib, designs, dup.layout, [r2It2!.id, r2Custom!.id], 0, 6);
    expect(moved.error).toBeUndefined();
    expect(moved.layout.assignments.find((a) => a.id === r2It2!.id)?.label).toBe('C01-Row2-08');
    expect(moved.layout.assignments.find((a) => a.id === r2Custom!.id)?.label).toBe('TOR-A 2');
  });

  it('remaps cross-row intra-selection serves when duplicating a multi-row pod block', () => {
    const base: DcLayout = {
      ...withColo(newLayout('pod', 'Pod'), {
        rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
        aisles: [newAisle('a1')],
        sequence: ['r1', 'a1', 'r2'],
      }),
      assignments: [
        { id: 'pwr-1', rowId: 'r1', startTile: 0, designId: 'pw', label: 'Row1-01', serves: ['it-1', 'it-2'] },
        { id: 'it-1', rowId: 'r1', startTile: 1, designId: 'it', label: 'Row1-02' },
        { id: 'it-2', rowId: 'r2', startTile: 0, designId: 'it', label: 'Row2-01' },
      ],
    };
    const { layout, ids } = duplicateElements(base, 'row', ['r2', 'r1']);
    expect(ids).toHaveLength(2);
    const [r3Id, r4Id] = ids;
    const r3Pwr = layout.assignments.find((a) => a.rowId === r3Id && a.startTile === 0)!;
    const r3It = layout.assignments.find((a) => a.rowId === r3Id && a.startTile === 1)!;
    const r4It = layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 0)!;
    expect(r3Pwr.serves).toEqual([r3It.id, r4It.id]);
  });

  it('copies intra-selection crossCables, suffixes custom rack labels, and clamps duplicated floating trays inside the room', () => {
    const swDev = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42ru' });
    const lib = library({ devices: [swDev], racks: [frame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });
    const swDesign = rackDesign({
      id: 'sw-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      placements: [newPlacement('sw1', swDev.id, 'SW1', rackAt(1))],
      crossRack: [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw1', portRef: 'osfp/2' },
      ],
    });
    const designs = (id: string) => (id === 'sw-rack' ? swDesign : undefined);
    const osfpCableId = lib.cableMedia
      .items()
      .find((c) => c.ends.a.connector === 'OSFP' && c.ends.b.connector === 'OSFP' && (c.maxLengthM ?? 100) >= 20)!.id;

    let l: DcLayout = withColo(newLayout('dc-dup', 'Pod Hall'), {
      rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2'), newRow('spine', 'Spine Row')],
      aisles: [newAisle('a1'), newAisle('a2')],
      sequence: ['row1', 'a1', 'row2', 'a2', 'spine'],
      trays: [
        newTray('t-a1', 'a1'),
        newTray('t-a2', 'a2'),
        newFloatingTray('ft-1', 'row1', 'spine', 8000),
      ],
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: 'row1', tile: 0 },
        { rowId: 'row1', tile: 1 },
        { rowId: 'row2', tile: 0 },
        { rowId: 'spine', tile: 0 },
      ],
      'sw-rack',
    ).layout;

    const [r1a, r1b, r2a, spineRack] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1a!.id ? { ...a, label: 'Compute-A' } : a)),
      crossCables: [
        {
          id: 'xc-intra-r1',
          mediaId: osfpCableId,
          from: [{ assignmentId: r1a!.id, placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: r1b!.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
        {
          id: 'xc-pod-r1-r2',
          mediaId: osfpCableId,
          from: [{ assignmentId: r1a!.id, placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ assignmentId: r2a!.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
        {
          id: 'xc-ext-spine',
          mediaId: osfpCableId,
          from: [{ assignmentId: r2a!.id, placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ assignmentId: spineRack!.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
    };

    const bomCableQty = (layout: DcLayout) =>
      buildDcBomGroups(lib, designs, layout).dc.crossRack.reduce((sum, ln) => sum + ln.qty, 0);

    expect(bomCableQty(l)).toBe(3);

    const singleRowDup = duplicateElements(l, 'row', ['row1']);
    const copiedRowId = singleRowDup.ids[0]!;
    const copiedRowRacks = singleRowDup.layout.assignments.filter((a) => a.rowId === copiedRowId);
    expect(copiedRowRacks.map((a) => a.label)).toEqual(['Compute-A 2', 'C01-Row4-02']);
    expect(new Set(singleRowDup.layout.assignments.map((a) => a.label)).size).toBe(singleRowDup.layout.assignments.length);
    expect(singleRowDup.layout.crossCables).toHaveLength(4);
    expect(bomCableQty(singleRowDup.layout)).toBe(4);
    expect(computeDcMetrics(lib, designs, singleRowDup.layout).warnings).toEqual([]);

    const thirdRowDup = duplicateElements(singleRowDup.layout, 'row', [copiedRowId]);
    const thirdRowRacks = thirdRowDup.layout.assignments.filter((a) => a.rowId === thirdRowDup.ids[0]);
    expect(thirdRowRacks.map((a) => a.label)).toEqual(['Compute-A 3', 'C01-Row5-02']);

    const podDup = duplicateElements(l, 'row', ['row2', 'row1']);
    expect(podDup.layout.crossCables).toHaveLength(5);
    expect(new Set(podDup.layout.crossCables!.map((c) => c.id)).size).toBe(5);
    const podLayoutWithSpan: DcLayout = withColo(podDup.layout, {
      trays: podDup.layout.colos[0]!.trays.map((t) => (t.id === 'ft-1' ? { ...t, toId: podDup.ids[1] } : t)),
    });
    expect(bomCableQty(podLayoutWithSpan)).toBe(5);
    expect(computeDcMetrics(lib, designs, podLayoutWithSpan).warnings).toEqual([]);

    let trayLayout = l;
    let lastTrayId = 'ft-1';
    for (let i = 0; i < 7; i++) {
      const r = duplicateElements(trayLayout, 'tray', [lastTrayId]);
      trayLayout = r.layout;
      lastTrayId = r.ids[0]!;
    }
    const lastTray = trayLayout.colos[0]!.trays.find((t) => t.id === lastTrayId)!;
    expect(lastTray.y).toBe(15700);
    expect(lastTray.y! + lastTray.widthMm).toBeLessThanOrEqual(trayLayout.colos[0]!.room.depthMm);
    expect(floorWarnings(trayLayout)).toEqual([]);
  });

  it('drops unselected cross-row Power and CDU serves on row duplication and keeps explicit empty serves isolated', () => {
    const powerShelf = device({
      id: 'ps-110',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    });
    const cduDev = device({
      id: 'cdu-110',
      category: 'cdu',
      height: { units: 48 },
      cooling: { capacityKw: 110, pumpW: 0 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 6_200, maxW: 7_400 },
      psus: undefined,
    });
    const powerFrame = rackFrame({ id: 'pwr-48', kind: 'power', units: 48 });
    const cduFrame = rackFrame({ id: 'cdu-48', kind: 'cdu', units: 48 });
    const itFrame = rackFrame({ id: 'it-48', units: 48, maxPowerW: 140_000 });
    const lib = library({ devices: [powerShelf, cduDev, gpuTray], racks: [powerFrame, cduFrame, itFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const powerRack = rackDesign({
      id: 'pwr-rack',
      name: 'Power Rack',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf.id, 'Power Shelf 1', rackAt(1))],
    });
    const cduRack = rackDesign({
      id: 'cdu-rack',
      name: 'CDU Rack',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cduDev.id, 'CDU 1', rackAt(1))],
    });
    const computeRack = rackDesign({
      id: 'cmp-rack',
      name: 'Compute Rack',
      templateId: itFrame.id,
      abbr: 'CMP',
      placements: Array.from({ length: 8 }, (_, idx) =>
        newPlacement(`gpu-${idx + 1}`, gpuTray.id, `GPU ${idx + 1}`, rackAt(idx + 1)),
      ),
    });
    const designMap = new Map([powerRack, cduRack, computeRack].map((d) => [d.id, d]));
    const designs = (id: string) => designMap.get(id);

    let l: DcLayout = withColo(newLayout('hall-1', 'Hall 1'), {
      rows: [
        { ...newRow('row1', 'Row 1'), tileCount: 2 },
        { ...newRow('row2', 'Row 2'), tileCount: 1 },
      ],
      sequence: ['row1', 'row2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }], 'pwr-rack').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 1 }, { rowId: 'row2', tile: 0 }], 'cmp-rack').layout;

    const [r1Pwr, r1Cmp, r2Cmp] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1Pwr!.id ? { ...a, serves: [r1Cmp!.id, r2Cmp!.id] } : a)),
    };

    const beforeMetrics = computeDcMetrics(lib, designs, l);
    expect(beforeMetrics.rackCount).toBe(3);
    expect(beforeMetrics.typicalW).toBe(99_200);
    expect(beforeMetrics.maxW).toBe(118_400);
    expect(beforeMetrics.warnings).toEqual([
      'C01-Row1-01: supply 109.80 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    const dup = duplicateElements(l, 'row', ['row1']);
    const row3Id = dup.ids[0]!;
    const [r3Pwr, r3Cmp] = dup.layout.assignments.filter((a) => a.rowId === row3Id);
    expect([r3Pwr!.label, r3Cmp!.label]).toEqual(['C01-Row3-01', 'C01-Row3-02']);
    expect(dup.layout.assignments.find((a) => a.id === r1Pwr!.id)?.serves).toEqual([r1Cmp!.id, r2Cmp!.id]);
    expect(r3Pwr!.serves).toEqual([r3Cmp!.id]);

    expect(infraGroups(lib, designs, dup.layout, 'power')).toMatchObject([
      { infraIds: [r1Pwr!.id], itIds: [r1Cmp!.id, r2Cmp!.id], capacityKw: 109.8, loadKw: 118.4, ok: false },
      { infraIds: [r3Pwr!.id], itIds: [r3Cmp!.id], capacityKw: 109.8, loadKw: 59.2, ok: true },
    ]);

    const afterMetrics = computeDcMetrics(lib, designs, dup.layout);
    expect(afterMetrics.rackCount).toBe(5);
    expect(afterMetrics.typicalW).toBe(148_800);
    expect(afterMetrics.maxW).toBe(177_600);
    expect(afterMetrics.warnings).toEqual([
      'C01-Row1-01: supply 109.80 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    const cduLayout: DcLayout = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1Pwr!.id ? { ...a, designId: 'cdu-rack' } : a)),
    };
    const cduDup = duplicateElements(cduLayout, 'row', ['row1']);
    const [r3Cdu, r3CduIt] = cduDup.layout.assignments.filter((a) => a.rowId === cduDup.ids[0]);
    expect(r3Cdu!.serves).toEqual([r3CduIt!.id]);
    expect(infraWarnings(lib, designs, cduDup.layout)).toEqual([
      'C01-Row1-01: cooling 110.00 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    const threeRowLayout: DcLayout = {
      ...dup.layout,
      assignments: dup.layout.assignments.map((a) =>
        a.id === r1Pwr!.id ? { ...a, serves: [r1Cmp!.id, r2Cmp!.id, r3Cmp!.id] } : a,
      ),
    };
    const blockDup = duplicateElements(threeRowLayout, 'row', ['row2', 'row1']);
    const [r4Id, r5Id] = blockDup.ids;
    const r4Pwr = blockDup.layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 0)!;
    const r4Cmp = blockDup.layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 1)!;
    const r5Cmp = blockDup.layout.assignments.find((a) => a.rowId === r5Id && a.startTile === 0)!;
    expect(r4Pwr.serves).toEqual([r4Cmp.id, r5Cmp.id]);

    const crossOnlyAndEmpty: DcLayout = {
      ...withColo(l, {
        rows: [{ ...newRow('row1', 'Row 1'), tileCount: 3 }, { ...newRow('row2', 'Row 2'), tileCount: 1 }],
      }),
      assignments: [
        { ...r1Pwr!, serves: [r2Cmp!.id] },
        r1Cmp!,
        { id: 'pwr-empty', rowId: 'row1', startTile: 2, designId: 'pwr-rack', label: 'Row1-03', serves: [] },
        r2Cmp!,
      ],
    };
    const edgeDup = duplicateElements(crossOnlyAndEmpty, 'row', ['row1']);
    const [edgePwrCrossOnly, edgeCmp, edgePwrEmpty] = edgeDup.layout.assignments.filter(
      (a) => a.rowId === edgeDup.ids[0],
    );
    expect(edgePwrCrossOnly!.serves).toBeUndefined();
    expect('serves' in edgePwrCrossOnly!).toBe(false);
    expect(edgePwrEmpty!.serves).toEqual([]);
    expect(edgePwrEmpty!.serves).not.toBe(crossOnlyAndEmpty.assignments[2]!.serves);
    expect(infraGroups(lib, designs, edgeDup.layout, 'power')).toMatchObject([
      { infraIds: [r1Pwr!.id], itIds: [r2Cmp!.id], ok: true },
      { infraIds: ['pwr-empty'], itIds: [], ok: true },
      { infraIds: [edgePwrCrossOnly!.id], itIds: [edgeCmp!.id], ok: true },
      { infraIds: [edgePwrEmpty!.id], itIds: [], ok: true },
    ]);
  });
});

describe('door duplication', () => {
  it('duplicates a door beside the original and preserves unset swing', () => {
    const a = addDoor(newLayout('l', 'L'));
    const dup = duplicateElements(a.layout, 'door', [a.id]);
    expect(dup.layout.colos[0]!.doors).toHaveLength(2);
    expect(dup.layout.colos[0]!.doors[1]).toMatchObject({
      id: dup.ids[0],
      name: 'Entry 2',
      kind: 'entry',
      wall: 'south',
      widthMm: 1200,
      offsetMm: 9400 + 1200 + 1000,
    });
    expect(dup.layout.colos[0]!.doors[1]!.swing).toBeUndefined();
    expect('swing' in dup.layout.colos[0]!.doors[1]!).toBe(false);
  });

  it('preserves door properties across all walls and swings, numbers sequentially, and clamps at wall end', () => {
    const base = withColo(newLayout('dc', 'DC'), {
      doors: [
        {
          id: 'door',
          name: 'Cargo Entry',
          kind: 'entry',
          swing: 'out',
          wall: 'south',
          offsetMm: 9400,
          widthMm: 2400,
        },
      ],
    });

    const dup1 = duplicateElements(base, 'door', ['door']);
    expect(dup1.ids).toEqual(['door-2']);
    expect(dup1.layout.colos[0]!.doors[1]).toEqual({
      id: 'door-2',
      name: 'Cargo Entry 2',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 12800,
      widthMm: 2400,
    });

    const dup2 = duplicateElements(dup1.layout, 'door', [dup1.ids[0]!]);
    expect(dup2.layout.colos[0]!.doors[2]).toEqual({
      id: 'door-3',
      name: 'Cargo Entry 3',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 16200,
      widthMm: 2400,
    });

    const dup3 = duplicateElements(dup2.layout, 'door', [dup2.ids[0]!]);
    expect(dup3.layout.colos[0]!.doors[3]).toEqual({
      id: 'door-4',
      name: 'Cargo Entry 4',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 17600,
      widthMm: 2400,
    });
    expect(floorWarnings(dup3.layout)).toEqual([]);

    const variants: Array<{ swing: DoorSwing; wall: Wall; kind: Door['kind']; widthMm: number }> = [
      { swing: 'in', wall: 'north', kind: 'exit', widthMm: 1500 },
      { swing: 'out', wall: 'east', kind: 'entry', widthMm: 2000 },
      { swing: 'slide-left', wall: 'west', kind: 'entry', widthMm: 3000 },
      { swing: 'slide-right', wall: 'south', kind: 'exit', widthMm: 1800 },
    ];
    for (const v of variants) {
      const single = withColo(newLayout('v', 'V'), {
        doors: [{ id: 'd1', name: 'Bay Door', offsetMm: 1000, ...v }],
      });
      const copied = duplicateElements(single, 'door', ['d1']).layout.colos[0]!.doors[1]!;
      expect(copied).toEqual({
        id: 'door',
        name: 'Bay Door 2',
        offsetMm: 1000 + v.widthMm + 1000,
        ...v,
      });
    }
  });

  it('avoids colliding Door N names when duplicating after deleting an earlier door', () => {
    const a = addDoor(newLayout('l', 'L'));
    const b = addDoor(a.layout, a.id);
    const onlyDoor2 = removeLayoutElements(b.layout, 'doors', [a.id]);
    const duplicatedDoor2 = duplicateElements(onlyDoor2, 'door', [b.id]);
    expect(duplicatedDoor2.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);
  });

  it('handles multi-door batch duplication, blank-name fallback, and per-colo name isolation with DC-unique IDs', () => {
    let twoColo = addColo(newLayout('dc', 'DC')).layout;
    twoColo = {
      ...twoColo,
      colos: [
        {
          ...twoColo.colos[0]!,
          doors: [
            { id: 'door', name: 'Cargo Entry', kind: 'entry', swing: 'slide-left', wall: 'south', offsetMm: 2000, widthMm: 2400 },
            { id: 'door-2', name: 'Cargo Entry 2', kind: 'entry', swing: 'slide-right', wall: 'south', offsetMm: 6000, widthMm: 2400 },
            { id: 'door-3', name: '   ', kind: 'exit', wall: 'north', offsetMm: 1000, widthMm: 1200 },
          ],
        },
        {
          ...twoColo.colos[1]!,
          doors: [
            { id: 'door-4', name: 'Cargo Entry', kind: 'entry', swing: 'out', wall: 'west', offsetMm: 3000, widthMm: 1800 },
          ],
        },
      ],
    };

    const dupC01 = duplicateElements(twoColo, 'door', ['door', 'door-2', 'door-3']);
    expect(dupC01.layout.colos[1]).toBe(twoColo.colos[1]);
    expect(dupC01.ids).toEqual(['door-5', 'door-6', 'door-7']);
    expect(dupC01.layout.colos[0]!.doors.slice(3)).toEqual([
      { id: 'door-5', name: 'Cargo Entry 3', kind: 'entry', swing: 'slide-left', wall: 'south', offsetMm: 5400, widthMm: 2400 },
      { id: 'door-6', name: 'Cargo Entry 4', kind: 'entry', swing: 'slide-right', wall: 'south', offsetMm: 9400, widthMm: 2400 },
      { id: 'door-7', name: 'Door 6', kind: 'exit', wall: 'north', offsetMm: 3200, widthMm: 1200 },
    ]);

    const dupC02 = duplicateElements(dupC01.layout, 'door', ['door-4']);
    expect(dupC02.ids).toEqual(['door-8']);
    expect(dupC02.layout.colos[1]!.doors[1]).toEqual({
      id: 'door-8',
      name: 'Cargo Entry 2',
      kind: 'entry',
      swing: 'out',
      wall: 'west',
      offsetMm: 5800,
      widthMm: 1800,
    });
    const allDoorIds = dupC02.layout.colos.flatMap((c) => c.doors.map((d) => d.id));
    expect(new Set(allDoorIds).size).toBe(allDoorIds.length);
  });
});
