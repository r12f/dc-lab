import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { loadExampleProject } from '../../test/examples';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { parseVirtual } from '../topo/virtual';
import { assignTiles, duplicateRacks, rackLabel, type TileRef } from './assign';
import { addColo, COLO_GAP_MM, coloOverlaps, duplicateColo, duplicateColos, moveColo, removeColo } from './colos';
import {
  crossCableWarnings,
  crossPairLengths,
  crossTraces,
  estimateRackPairLengthM,
  hasRackPairTrayRoute,
  planCrossCables,
} from './cross-cables';
import { addDoor } from './doors';
import { duplicateElements } from './duplicate';
import { newColo, newFacility, newLayout, newRow } from './factory';
import { floorWarnings } from './floor-plan';
import { synthesizeDcLayoutFromTopo } from './from-topo';
import { addAisleAfter, addFacilityNear, addFloatingTray, addRowAfter, addTrayOver } from './insert';
import { buildDcBomGroups, computeDcMetrics } from './metrics';
import { relabelAssignment, renameColo, updateRows } from './move';
import type { DesignLookup } from './tiles';
import { traceDrawing, traceTopology, type TopoTrace } from './topo-trace';
import type { Colo, DcLayout } from './types';

function makeMultiColoFixture() {
  const itFrame = rackFrame({ id: 'net-42ru', units: 42, widthMm: 600, depthMm: 1200, heightMm: 2000 });
  const cduFrame = rackFrame({ id: 'cdu-frame', kind: 'cdu', units: 48, widthMm: 600 });
  const sw = device({
    id: 'sw-800',
    category: 'switch',
    power: { typicalW: 1000, maxW: 1400 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
  });
  const srv = device({
    id: 'srv-800',
    category: 'server',
    power: { typicalW: 3000, maxW: 4000 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const floorPdu = device({
    id: 'dc-pdu-floor',
    name: 'DC Floor PDU',
    category: 'dc-pdu',
    power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
  });
  const cduDev = device({
    id: 'cdu-110kw',
    name: 'CDU Sidecar',
    category: 'cdu',
    cooling: { capacityKw: 110, pumpW: 500 },
  });
  const lib = library({ devices: [sw, srv, floorPdu, cduDev], racks: [itFrame, cduFrame] });

  let swRack = rackDesign({
    id: 'net-rack',
    name: 'Net Rack',
    templateId: itFrame.id,
    abbr: 'NET',
    placements: [
      newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      {
        ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DAC', cableId: 'dac-800g' } },
      },
    ],
    cables: [
      {
        id: 'c-inrack',
        mediaId: 'dac-800g',
        from: [{ placementId: 'srv1', portRef: 'be/1' }],
        to: [{ placementId: 'sw1', portRef: 'osfp/3' }],
        route: 'left',
        quantity: 1,
      },
    ],
  });
  swRack = {
    ...swRack,
    crossRack: toggleCrossRack(
      swRack,
      [
        { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
        { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
      ],
      lib,
    ).crossRack,
  };

  const cduDesign: RackDesign = rackDesign({
    id: 'cdu-sidecar',
    name: 'CDU Sidecar',
    templateId: cduFrame.id,
    abbr: 'CDU',
    placements: [newPlacement('cdu1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
  });

  const designs = (id: string) => (id === swRack.id ? swRack : id === cduDesign.id ? cduDesign : undefined);
  return { lib, swRack, cduDesign, floorPdu, cduDev, itFrame, designs };
}

describe('multi-colo layout operations, cabling, metrics, and tracing', () => {
  it('computes cross-colo cable length, sums totals and BOM across colos, warns on colo budget and over-length cables, and traces across colos', () => {
    const { lib, swRack, floorPdu, itFrame, designs } = makeMultiColoFixture();

    expect(rackLabel('C01', 'R001', 16)).toBe('C01-R001-17');
    expect(rackLabel('R001', 16)).toBe('R001-17');

    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 20,
      rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
      aisles: [{ id: 'a1', kind: 'hot', widthMm: 1200 }],
      sequence: ['r1', 'a1'],
      trays: [{ id: 't1', kind: 'data', overId: 'a1', widthMm: 600 }],
      facilities: [{ ...newFacility('pdu-c1', 'pdu', 400, 400, 'PDU C1'), deviceId: floorPdu.id, rowIds: ['r1'] }],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 30_000, 10_000),
      powerBudgetKw: 5,
      rows: [{ ...newRow('r2', 'R01'), tileCount: 10 }],
      aisles: [{ id: 'a2', kind: 'hot', widthMm: 1200 }],
      sequence: ['r2', 'a2'],
      trays: [{ id: 't2', kind: 'data', overId: 'a2', widthMm: 600 }],
      facilities: [{ ...newFacility('pdu-c2', 'pdu', 400, 400, 'PDU C2'), deviceId: floorPdu.id, rowIds: ['r2'] }],
    };

    let dc: DcLayout = { ...newLayout('dc-multi', 'Campus Alpha'), colos: [colo1, colo2] };
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r1', tile: 0 }], swRack.id).layout;
    dc = assignTiles(
      lib,
      designs,
      dc,
      [
        { rowId: 'r2', tile: 0 },
        { rowId: 'r2', tile: 3 },
      ],
      swRack.id,
    ).layout;

    const [c1Rack] = dc.assignments.filter((a) => a.rowId === 'r1');
    const [c2Rack1, c2Rack2] = dc.assignments.filter((a) => a.rowId === 'r2');
    expect(c1Rack!.label).toBe('C01-R01-01');
    expect(c2Rack1!.label).toBe('C02-R01-01');
    expect(c2Rack2!.label).toBe('C02-R01-04');

    expect(relabelAssignment(dc, c2Rack1!.id, 'C01-R01-01').assignments.find((a) => a.id === c2Rack1!.id)?.label).toBe(
      'C02-R01-01',
    );
    expect(updateRows(dc, ['r2'], { name: 'R01' }).colos[1]!.rows[0]!.name).toBe('R01');

    const withAddedRow = addRowAfter(dc, undefined, 'colo-2');
    const withAddedAisle = addAisleAfter(withAddedRow.layout, undefined, false, 'colo-2');
    const withAddedTray = addTrayOver(withAddedAisle.layout, withAddedAisle.id, 'colo-2');
    const withFloatTray = addFloatingTray(withAddedTray.layout, undefined, undefined, 'colo-2');
    const withFac = addFacilityNear(withFloatTray.layout, 'cooling', undefined, 'colo-2');
    const withDoor1 = addDoor(withFac.layout, undefined, 'colo-1');
    const withDoor2 = addDoor(withDoor1.layout, undefined, 'colo-2');
    const dupRow = duplicateElements(withDoor2.layout, 'row', ['r2']);
    const allIds = dupRow.layout.colos.flatMap((c) => [
      ...c.rows.map((x) => x.id),
      ...c.aisles.map((x) => x.id),
      ...c.trays.map((x) => x.id),
      ...c.facilities.map((x) => x.id),
      ...c.doors.map((x) => x.id),
    ]);
    expect(new Set(allIds).size).toBe(allIds.length);

    const h = itFrame.heightMm / 1000;
    const expectedCrossColoLength = Math.ceil((2 * h + (30 + 11.8) + 1) * 2) / 2;
    expect(estimateRackPairLengthM(lib, designs, dc, c1Rack!.id, c2Rack2!.id)).toBe(expectedCrossColoLength);
    expect(hasRackPairTrayRoute(lib, designs, dc, c1Rack!.id, c2Rack2!.id)).toBe(true);

    const crossColoPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: c1Rack!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: c2Rack2!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    const sameColoPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: c2Rack1!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: c2Rack2!.id, placementId: 'sw1', portRef: 'osfp/2' }],
      'aoc-800g',
    );
    expect(crossColoPlan.error).toBeUndefined();
    expect(sameColoPlan.error).toBeUndefined();

    dc = {
      ...dc,
      crossCables: [
        { id: 'xc-colo', ...crossColoPlan.cables[0]! },
        { id: 'xc-c2', ...sameColoPlan.cables[0]! },
      ],
    };

    const pairLengths = crossPairLengths(lib, designs, dc);
    expect(pairLengths.get(`${c1Rack!.id}|${c2Rack2!.id}`)).toBe(expectedCrossColoLength);
    const sameColoLength = estimateRackPairLengthM(lib, designs, dc, c2Rack1!.id, c2Rack2!.id)!;
    expect(pairLengths.get(`${c2Rack1!.id}|${c2Rack2!.id}`)).toBe(sameColoLength);

    const allTraces = crossTraces(lib, designs, dc);
    expect(allTraces).toHaveLength(2);
    expect(allTraces.filter((t) => t.coloId === 'colo-2')).toHaveLength(1);
    expect(allTraces.filter((t) => t.coloId === 'colo-1')).toHaveLength(0);
    expect(allTraces.filter((t) => t.coloId === undefined)).toHaveLength(1);
    expect(crossCableWarnings(lib, designs, dc)).toEqual([]);

    const baseAoc = lib.cableMedia.get('aoc-800g')!;
    const shortAoc = { ...baseAoc, id: 'short-smf-30m', name: 'Short SMF Patch (max 30 m)', maxLengthM: 30 };
    const libWithShort = library({
      devices: lib.devices.items(),
      racks: [itFrame],
      cableMedia: [shortAoc],
    });
    const overLenDc: DcLayout = {
      ...dc,
      crossCables: [{ id: 'xc-over', ...crossColoPlan.cables[0]!, mediaId: shortAoc.id }],
    };
    expect(crossCableWarnings(libWithShort, designs, overLenDc)).toEqual([
      `C01-R01-01 ↔ C02-R01-04: Short SMF Patch (max 30 m) length ${expectedCrossColoLength} m exceeds max 30 m`,
    ]);

    const m1 = computeDcMetrics(lib, designs, { ...newLayout('c1', 'C1'), colos: [colo1], assignments: [c1Rack!] });
    const m2 = computeDcMetrics(lib, designs, {
      ...newLayout('c2', 'C2'),
      colos: [{ ...colo2, powerBudgetKw: undefined }],
      assignments: [c2Rack1!, c2Rack2!],
      crossCables: [{ id: 'xc-c2', ...sameColoPlan.cables[0]! }],
    });
    const mTotal = computeDcMetrics(lib, designs, dc);
    expect(mTotal.rackCount).toBe(m1.rackCount + m2.rackCount);
    expect(mTotal.typicalW).toBe(m1.typicalW + m2.typicalW);
    expect(mTotal.maxW).toBe(m1.maxW + m2.maxW);
    expect(mTotal.weightKg).toBeCloseTo(m1.weightKg + m2.weightKg, 6);
    expect(mTotal.colos).toHaveLength(2);
    expect(mTotal.colos[0]).toMatchObject({ coloId: 'colo-1', name: 'C01', rackCount: 1, tilesUsed: 1, totalTiles: 10, budgetW: 20_000 });
    expect(mTotal.colos[1]).toMatchObject({ coloId: 'colo-2', name: 'C02', rackCount: 2, tilesUsed: 2, totalTiles: 10, budgetW: 5_000 });
    expect(mTotal.warnings.some((w) => w.startsWith('C02: ') && w.endsWith(' kW exceeds 5 kW budget'))).toBe(true);

    const groups = buildDcBomGroups(lib, designs, dc);
    expect(groups.dc.facilities.find((l) => l.itemTypeId === floorPdu.id)?.qty).toBe(2);
    expect(groups.dc.crossRack.map((l) => [l.lengthM, l.qty])).toEqual([
      [expectedCrossColoLength, 1],
      [sameColoLength, 1],
    ]);

    const renamed = renameColo(dc, 'colo-1', 'C03');
    expect(renamed.colos[0]!.name).toBe('C03');
    expect(renamed.assignments.find((a) => a.id === c1Rack!.id)?.label).toBe('C03-R01-01');

    const traceRes = traceTopology(
      lib,
      designs,
      dc,
      { assignmentId: c1Rack!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: c2Rack1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(traceRes.links.length).toBeGreaterThanOrEqual(4);
    const traceObj: TopoTrace = {
      id: 'tr-cross-colo',
      name: 'C01-R01-01 · SRV1 → C02-R01-01 · SRV1',
      layoutId: dc.id,
      a: { assignmentId: c1Rack!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      b: { assignmentId: c2Rack1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      ...traceRes,
    };
    expect(traceDrawing(lib, designs, dc, traceObj, new Set()).nodes.map((n) => n.rack)).toEqual(
      expect.arrayContaining(['C01-R01-01', 'C02-R01-04', 'C02-R01-01']),
    );
  });

  it('adds, moves, duplicates, and deletes colos while keeping IDs/labels unique and remapping intra-colo cables and serves', () => {
    const { lib, swRack, cduDesign, floorPdu, cduDev, designs } = makeMultiColoFixture();

    const baseForAdd: DcLayout = {
      ...newLayout('dc-add', 'Campus Add'),
      colos: [
        { ...newColo('colo-1', 'C01', 40_000, 2_000), room: { widthMm: 20_000, depthMm: 16_000 } },
        {
          ...newColo('colo-2', 'C02', 0, 0),
          room: { widthMm: 12_000, depthMm: 10_000 },
          whitespace: { x: 3000, y: 2000, widthMm: 14_000, depthMm: 12_000 },
        },
      ],
    };
    const added = addColo(baseForAdd);
    const c3Added = added.layout.colos.find((c) => c.id === added.id)!;
    expect(c3Added.id).toBe('colo-3');
    expect(c3Added.name).toBe('C03');
    expect(c3Added.room).toEqual({ widthMm: 12_000, depthMm: 10_000 });
    expect(c3Added.x).toBe(40_000 + 20_000 + COLO_GAP_MM);
    expect(c3Added.y).toBe(2_000);
    expect(floorWarnings(c3Added)).toEqual([]);

    const movedSnapped = moveColo(added.layout, c3Added.id, 12_049, 460);
    expect(movedSnapped.colos.find((c) => c.id === c3Added.id)).toMatchObject({ x: 12_000, y: 500 });
    expect(coloOverlaps(movedSnapped).warnings).toEqual([]);
    const movedOverlapping = moveColo(movedSnapped, c3Added.id, 11_900, 500);
    expect(coloOverlaps(movedOverlapping).warnings).toEqual(['C02 overlaps C03']);
    expect(floorWarnings(movedOverlapping)).toContain('C02 overlaps C03');
    expect(computeDcMetrics(lib, designs, movedOverlapping).warnings).toContain('C02 overlaps C03');

    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 50,
      rows: [
        { ...newRow('r1', 'R01'), tileCount: 12, frontFacing: 'west' },
        { ...newRow('r2', 'R02'), tileCount: 12, frontFacing: 'east' },
      ],
      aisles: [
        { id: 'a-hot', kind: 'hot', widthMm: 1200 },
        { id: 'a-cold', kind: 'cold', widthMm: 1200 },
      ],
      sequence: ['a-cold', 'r1', 'a-hot', 'r2'],
      trays: [
        { id: 't-over', kind: 'data', overId: 'a-hot', widthMm: 600 },
        { id: 't-float', kind: 'data', floating: true, fromId: 'r1', toId: 'r2', y: 4000, widthMm: 300 },
      ],
      facilities: [
        { ...newFacility('pdu-1', 'pdu', 400, 400, 'PDU 1'), deviceId: floorPdu.id, rowIds: ['r1', 'r2'] },
        { ...newFacility('cool-1', 'cooling', 2000, 400, 'CRAH 1'), deviceId: cduDev.id, aisleIds: ['a-hot'] },
      ],
      doors: [{ id: 'door-1', name: 'Main Entry', wall: 'south', offsetMm: 9400, widthMm: 1200, kind: 'entry' }],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 23_000, 0),
      powerBudgetKw: 50,
      rows: [{ ...newRow('r-c2', 'R01'), tileCount: 10 }],
      aisles: [{ id: 'a-c2', kind: 'hot', widthMm: 1200 }],
      sequence: ['r-c2', 'a-c2'],
      trays: [{ id: 't-c2', kind: 'data', overId: 'a-c2', widthMm: 600 }],
      facilities: [],
      doors: [],
    };

    let dc: DcLayout = {
      ...newLayout('dc-dup', 'Campus Dup'),
      colos: [colo1, colo2],
      assignments: [
        { id: 'cdu-mix', rowId: 'r1', startTile: 0, designId: cduDesign.id, label: 'C01-R01-01', serves: ['it-auto', 'it-c2'] },
        { id: 'cdu-ext-only', rowId: 'r1', startTile: 1, designId: cduDesign.id, label: 'C01-R01-02', serves: ['it-c2'] },
        { id: 'cdu-none', rowId: 'r1', startTile: 2, designId: cduDesign.id, label: 'C01-R01-03', serves: [] },
        { id: 'it-auto', rowId: 'r1', startTile: 3, designId: swRack.id, label: 'C01-R01-04' },
        { id: 'it-legacy', rowId: 'r1', startTile: 5, designId: swRack.id, label: 'R01-06' },
        { id: 'it-custom', rowId: 'r2', startTile: 0, designId: swRack.id, label: 'Core-SW' },
        { id: 'it-c2', rowId: 'r-c2', startTile: 0, designId: swRack.id, label: 'C02-R01-01' },
        { id: 'cdu-c2', rowId: 'r-c2', startTile: 2, designId: cduDesign.id, label: 'C02-R01-03', serves: ['it-auto', 'it-c2'] },
      ],
    };

    const intraPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'it-auto', placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: 'it-custom', placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    const crossPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'it-auto', placementId: 'sw1', portRef: 'osfp/2' }],
      [{ assignmentId: 'it-c2', placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    dc = {
      ...dc,
      crossCables: [
        { id: 'xc-intra', ...intraPlan.cables[0]! },
        { id: 'xc-cross', ...crossPlan.cables[0]! },
      ],
    };

    const dup = duplicateColo(dc, 'colo-1');
    expect(dup.id).toBe('colo-3');
    const c3 = dup.layout.colos.find((c) => c.id === 'colo-3')!;
    expect(c3.name).toBe('C03');
    expect(c3.x).toBe(23_000 + 20_000 + COLO_GAP_MM);
    expect(c3.powerBudgetKw).toBe(50);
    expect(floorWarnings(dup.layout)).toEqual([]);

    const everyId = [
      ...dup.layout.colos.map((c) => c.id),
      ...dup.layout.colos.flatMap((c) => [
        ...c.rows.map((x) => x.id),
        ...c.aisles.map((x) => x.id),
        ...c.trays.map((x) => x.id),
        ...c.facilities.map((x) => x.id),
        ...c.doors.map((x) => x.id),
      ]),
      ...dup.layout.assignments.map((a) => a.id),
      ...(dup.layout.crossCables ?? []).map((c) => c.id),
    ];
    expect(new Set(everyId).size).toBe(everyId.length);
    expect(new Set(dup.layout.assignments.map((a) => a.label)).size).toBe(dup.layout.assignments.length);

    const c3RowIds = new Set(c3.rows.map((r) => r.id));
    const c3AisleIds = new Set(c3.aisles.map((a) => a.id));
    expect(c3.facilities.find((f) => f.kind === 'pdu')!.rowIds?.every((id) => c3RowIds.has(id))).toBe(true);
    expect(c3.facilities.find((f) => f.kind === 'cooling')!.aisleIds?.every((id) => c3AisleIds.has(id))).toBe(true);

    const c3Racks = dup.layout.assignments.filter((a) => c3RowIds.has(a.rowId));
    expect(c3Racks.map((a) => a.label)).toEqual([
      'C03-R01-01',
      'C03-R01-02',
      'C03-R01-03',
      'C03-R01-04',
      'C03-R01-06',
      'Core-SW 2',
    ]);
    const c3ItAuto = c3Racks.find((a) => a.label === 'C03-R01-04')!;
    const c3ItCustom = c3Racks.find((a) => a.label === 'Core-SW 2')!;
    expect(c3Racks.find((a) => a.label === 'C03-R01-01')!.serves).toEqual([c3ItAuto.id]);
    expect(c3Racks.find((a) => a.label === 'C03-R01-02')!.serves).toBeUndefined();
    expect(c3Racks.find((a) => a.label === 'C03-R01-03')!.serves).toEqual([]);

    expect(dup.layout.crossCables).toHaveLength(3);
    const c3Cables = (dup.layout.crossCables ?? []).filter((c) => c.id !== 'xc-intra' && c.id !== 'xc-cross');
    expect(c3Cables).toHaveLength(1);
    expect(c3Cables[0]!.from[0]!.assignmentId).toBe(c3ItAuto.id);
    expect(c3Cables[0]!.to[0]!.assignmentId).toBe(c3ItCustom.id);

    const afterDeleteC1 = removeColo(dup.layout, 'colo-1');
    expect(afterDeleteC1.colos.map((c) => c.name)).toEqual(['C02', 'C03']);
    expect(afterDeleteC1.assignments.some((a) => a.id === 'it-auto')).toBe(false);
    expect(afterDeleteC1.crossCables?.map((c) => c.id)).toEqual([c3Cables[0]!.id]);
    expect(afterDeleteC1.assignments.find((a) => a.id === 'cdu-c2')?.serves).toEqual(['it-c2']);
  });
});

describe('colo duplication', () => {
  it('duplicates multiple colos, rows, and racks while preserving custom/auto names, serves scoping, and intra-colo cables', () => {
    const swDev = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const cduDev = device({
      id: 'cdu-110',
      category: 'cdu',
      height: { units: 48 },
      cooling: { capacityKw: 110, pumpW: 0 },
    });
    const floorPdu = device({
      id: 'dc-pdu-300',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const netFrame = rackFrame({ id: 'net-42', units: 42 });
    const cduFrame = rackFrame({ id: 'cdu-48', kind: 'cdu', units: 48 });
    const lib = library({ devices: [swDev, cduDev, floorPdu], racks: [netFrame, cduFrame] });

    const swBase = rackDesign({
      id: 'sw-rack',
      name: 'Switch Rack',
      templateId: netFrame.id,
      abbr: 'SWR',
      placements: [newPlacement('sw1', swDev.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    const swRack: RackDesign = {
      ...swBase,
      crossRack: toggleCrossRack(
        swBase,
        [
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
        ],
        lib,
      ).crossRack,
    };
    const cduRack = rackDesign({
      id: 'cdu-rack',
      name: 'CDU Rack',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs: DesignLookup = (id) => (id === swRack.id ? swRack : id === cduRack.id ? cduRack : undefined);
    const aocCable = lib.cableMedia
      .items()
      .find((c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'))!;

    const c1: Colo = {
      ...newColo('colo-1', 'C01', 30_000, 1_500),
      powerBudgetKw: 120,
      rows: [
        { ...newRow('r-c1-1', 'R01'), tileCount: 12 },
        { ...newRow('r-c1-2', 'R02'), tileCount: 12 },
      ],
      aisles: [{ id: 'a-c1', kind: 'hot', widthMm: 1200 }],
      sequence: ['r-c1-1', 'a-c1', 'r-c1-2'],
      facilities: [{ ...newFacility('pdu-c1', 'pdu', 400, 400, 'PDU 1'), deviceId: floorPdu.id, rowIds: ['r-c1-1'] }],
    };
    const c2: Colo = {
      ...newColo('colo-2', 'Hall West', 0, 0),
      powerBudgetKw: 80,
      rows: [{ ...newRow('r-c2-1', 'R01'), tileCount: 12 }],
      sequence: ['r-c2-1'],
    };

    let dc: DcLayout = {
      ...newLayout('dc-multi', 'Acme Campus'),
      colos: [c1, c2],
      assignments: [
        { id: 'r-1', rowId: 'r-c1-1', startTile: 0, designId: swRack.id, label: 'C01-R01-01' },
        { id: 'r-2', rowId: 'r-c1-2', startTile: 0, designId: swRack.id, label: 'Spine-Core' },
        { id: 'r-3', rowId: 'r-c1-1', startTile: 2, designId: cduRack.id, label: 'C01-R01-03', serves: ['r-1', 'r-4'] },
        { id: 'r-4', rowId: 'r-c2-1', startTile: 0, designId: swRack.id, label: 'HallWest-R01-01' },
        { id: 'r-5', rowId: 'r-c2-1', startTile: 2, designId: cduRack.id, label: 'HallWest-R01-03', serves: ['r-1'] },
      ],
    };

    const intraC1 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'r-1', placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: 'r-2', placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    const interC12 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'r-1', placementId: 'sw1', portRef: 'osfp/2' }],
      [{ assignmentId: 'r-4', placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    dc = {
      ...dc,
      crossCables: [
        { id: 'xc-intra', ...intraC1.cables[0]! },
        { id: 'xc-inter', ...interC12.cables[0]! },
      ],
    };

    const dup = duplicateColos(dc, ['colo-1', 'colo-2']);
    expect(dup.ids).toEqual(['colo-3', 'colo-4']);
    const c3 = dup.layout.colos.find((c) => c.id === 'colo-3')!;
    const c4 = dup.layout.colos.find((c) => c.id === 'colo-4')!;
    expect(c3.name).toBe('C03');
    expect(c4.name).toBe('Hall West 2');
    expect(c3.x).toBe(30_000 + 20_000 + COLO_GAP_MM);
    expect(c3.y).toBe(1_500);
    expect(c4.x).toBe(c3.x + 20_000 + COLO_GAP_MM);
    expect(c4.y).toBe(0);
    expect(floorWarnings(dup.layout)).toEqual([]);

    const c3Racks = dup.layout.assignments.filter((a) => c3.rows.some((r) => r.id === a.rowId));
    const c4Racks = dup.layout.assignments.filter((a) => c4.rows.some((r) => r.id === a.rowId));
    expect(c3Racks.map((a) => a.label)).toEqual(['C03-R01-01', 'Spine-Core 2', 'C03-R01-03']);
    expect(c4Racks.map((a) => a.label)).toEqual(['HallWest2-R01-01', 'HallWest2-R01-03']);
    expect(c3Racks[2]!.serves).toEqual([c3Racks[0]!.id]);
    expect(c4Racks[1]!.serves).toBeUndefined();
    expect(dup.layout.crossCables).toHaveLength(3);

    const tileBatch: TileRef[] = [4, 5, 6].map((tile) => ({ rowId: c3.rows[0]!.id, tile }));
    const assigned = assignTiles(lib, designs, dup.layout, tileBatch, swRack.id);
    expect(assigned.ids).toHaveLength(3);
    expect(assigned.skipped).toEqual([]);
    const rackDup = duplicateRacks(lib, designs, assigned.layout, assigned.ids);
    expect(rackDup.ids).toHaveLength(3);
    const allIds = rackDup.layout.assignments.map((a) => a.id);
    const allLabels = rackDup.layout.assignments.map((a) => a.label);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(new Set(allLabels).size).toBe(allLabels.length);
  });

  it('duplicates 1 colo, 6 colos, and 20 rows on the 32-colo 20,992-rack generated cluster in sub-second linear time', async () => {
    const proj = await loadExampleProject();
    const lib = library(proj);
    const topo = proj.topologies.find((t) => t.id === 'rail-32plane-512su-8x100g') ?? proj.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const synth = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: proj.rackDesigns,
      lib,
      layoutId: 'rail-32-colo',
      layoutName: virtual.name || topo.id,
      dcSpec: { ...virtual.dc, coloRows: 4, coloColumns: 8, coloPowerKw: 30_000 },
    });
    const layout = synth.layout;
    expect(layout.colos).toHaveLength(32);
    expect(layout.assignments).toHaveLength(20_992);

    const c1Racks = synth.coloSummaries[0]!.rackCount;
    const tDup1 = performance.now();
    const dup1 = duplicateColos(layout, [layout.colos[0]!.id]);
    const dup1Ms = performance.now() - tDup1;
    expect(dup1.layout.colos).toHaveLength(33);
    expect(dup1.layout.assignments).toHaveLength(20_992 + c1Racks);
    expect(dup1Ms).toBeLessThan(250);

    const sixColoIds = layout.colos.slice(0, 6).map((c) => c.id);
    const sixColoRacks = synth.coloSummaries.slice(0, 6).reduce((acc, s) => acc + s.rackCount, 0);
    const expectedDup6Racks = 20_992 + sixColoRacks;
    const tDup6 = performance.now();
    const dup6 = duplicateColos(layout, sixColoIds);
    const dup6Ms = performance.now() - tDup6;
    expect(dup6.ids).toHaveLength(6);
    expect(dup6.layout.colos).toHaveLength(38);
    expect(dup6.layout.assignments).toHaveLength(expectedDup6Racks);
    expect(dup6Ms).toBeLessThan(400);

    const rackIds = dup6.layout.assignments.map((a) => a.id);
    const rackLabels = dup6.layout.assignments.map((a) => a.label);
    expect(new Set(rackIds).size).toBe(expectedDup6Racks);
    expect(new Set(rackLabels).size).toBe(expectedDup6Racks);
    expect(floorWarnings(dup6.layout)).toEqual([]);

    const rowToColo = new Map<string, string>();
    for (const c of dup6.layout.colos) {
      for (const r of c.rows) rowToColo.set(r.id, c.id);
    }
    const rackToColo = new Map<string, string>();
    for (const a of dup6.layout.assignments) {
      rackToColo.set(a.id, rowToColo.get(a.rowId)!);
    }
    const newColoIdSet = new Set(dup6.ids);
    let checkedCopiedServes = 0;
    for (const a of dup6.layout.assignments) {
      const cid = rackToColo.get(a.id)!;
      if (!newColoIdSet.has(cid) || !a.serves?.length) continue;
      checkedCopiedServes++;
      for (const targetId of a.serves) {
        expect(rackToColo.get(targetId)).toBe(cid);
      }
    }
    expect(checkedCopiedServes).toBeGreaterThan(0);

    const c1RowIds = layout.colos[0]!.rows.map((r) => r.id);
    const tDupRows = performance.now();
    const dupRows = duplicateElements(layout, 'row', c1RowIds);
    const dupRowsMs = performance.now() - tDupRows;
    expect(dupRows.ids).toHaveLength(c1RowIds.length);
    expect(dupRows.layout.assignments).toHaveLength(21_616);
    expect(dupRowsMs).toBeLessThan(250);
  });
});
