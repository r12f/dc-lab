import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { buildLayoutDerived } from './derived';
import {
  computeFacilityLoads,
  facilityCapacityKw,
  normalizeFacilityForKind,
  pruneFacilityLinks,
  rowHotAisle,
} from './facility-load';
import { newAisle, newCrossAisle, newFacility, newLayout, newRow, withColo } from './factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout, Facility, Row } from './types';

describe('rowHotAisle', () => {
  it('ignores cross aisles and resolves the rear hot aisle based on frontFacing', () => {
    const l = withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2'), newRow('r3', 'Row 3'), newRow('r4', 'Row 4')],
      aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newCrossAisle('x1')],
      sequence: ['r1', 'a1', 'r2', 'x1', 'r3', 'a2', 'r4'],
    });
    expect(rowHotAisle(l, 'r4')).toBeUndefined();
    const facingEast = withColo(l, {
      rows: l.colos[0]!.rows.map((r) => (r.id === 'r4' ? { ...r, frontFacing: 'east' } : r)),
    });
    expect(rowHotAisle(facingEast, 'r4')).toBe('a2');
  });
});

describe('facility unknown device warnings and normalization', () => {
  it('reports unknown facility devices in computeFacilityLoads, computeDcMetrics, and buildLayoutDerived', () => {
    const pdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'missing-pdu' };
    const cooling = { ...newFacility('cooling', 'cooling', 1600, 200, 'CRAH 1'), deviceId: 'missing-chiller' };
    const layout: DcLayout = withColo(newLayout('dc-layout', 'New DC layout'), {
      facilities: [pdu, cooling],
    });
    const lib = library();
    const designs = () => undefined;

    const expectedWarnings = [
      'PDU 1: unknown device "missing-pdu"',
      'CRAH 1: unknown device "missing-chiller"',
    ];
    expect(computeFacilityLoads(lib, designs, layout).warnings).toEqual(expectedWarnings);
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.warnings).toEqual(expectedWarnings);
    expect(metrics.colos[0]?.hasProblem).toBe(true);

    const derived = buildLayoutDerived(lib, designs, layout);
    expect(derived.facilityLoads.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.colos[0]?.hasProblem).toBe(true);

    const multiColoLayout: DcLayout = {
      ...layout,
      colos: [
        layout.colos[0]!,
        { ...layout.colos[0]!, id: 'colo-2', name: 'C02', x: 25000, facilities: [] },
      ],
    };
    expect(computeDcMetrics(lib, designs, multiColoLayout).warnings).toEqual([
      'C01 · PDU 1: unknown device "missing-pdu"',
      'C01 · CRAH 1: unknown device "missing-chiller"',
    ]);
    expect(buildLayoutDerived(lib, designs, multiColoLayout).metrics.warnings).toEqual([
      'C01 · PDU 1: unknown device "missing-pdu"',
      'C01 · CRAH 1: unknown device "missing-chiller"',
    ]);
  });

  it('preserves unknown deviceId for matching kinds, clears it on kind=other, and clears incompatible known devices', () => {
    const chiller = device({ id: 'chiller-1', name: 'In-Row Chiller', category: 'chiller' });
    const lib = library({ devices: [chiller] });

    const unknownPdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'missing-pdu' };
    expect(normalizeFacilityForKind(lib, unknownPdu).deviceId).toBe('missing-pdu');
    expect(normalizeFacilityForKind(lib, { ...unknownPdu, kind: 'other' }).deviceId).toBeUndefined();

    const wrongCategoryPdu = { ...newFacility('pdu-2', 'pdu', 200, 200, 'PDU 2'), deviceId: chiller.id };
    expect(normalizeFacilityForKind(lib, wrongCategoryPdu).deviceId).toBeUndefined();
  });
});

describe('facility load calculation', () => {
  const loadServer = device({
    id: 'load-100',
    category: 'server',
    height: { units: 2 },
    power: { typicalW: 100_000, maxW: 100_000 },
    ports: [],
  });
  const powerShelf = device({
    id: 'ps-110',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 110_000 },
  });
  const chillerDev = device({
    id: 'chill-40',
    category: 'chiller',
    height: { units: 2 },
    power: { typicalW: 5_000, maxW: 5_000 },
    cooling: { capacityKw: 40, pumpW: 0 },
  });
  const dcPdu = device({
    id: 'pdu-300',
    category: 'dc-pdu',
    power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
  });

  const itFrame = rackFrame({ id: 'it-48ru', units: 48 });
  const powerFrame = rackFrame({ id: 'power-48ru', kind: 'power', units: 48 });
  const chillerFrame = rackFrame({ id: 'chiller-48ru', kind: 'chiller', units: 48 });

  const lib = library({
    devices: [loadServer, powerShelf, chillerDev, dcPdu],
    racks: [itFrame, powerFrame, chillerFrame],
  });

  const at = { kind: 'rack' as const, position: 1, face: 'front' as const };
  const itD = rackDesign({ id: 'it', name: 'IT', templateId: itFrame.id, placements: [newPlacement('l', loadServer.id, 'L', at)] });
  const pw = rackDesign({ id: 'pw', name: 'P', templateId: powerFrame.id, placements: [newPlacement('s', powerShelf.id, 'PS', at)] });
  const ch = rackDesign({ id: 'ch', name: 'C', templateId: chillerFrame.id, placements: [newPlacement('c', chillerDev.id, 'CH', at)] });
  const all: RackDesign[] = [itD, pw, ch];
  const designs = (id: string) => all.find((d) => d.id === id);

  const row = (id: string, frontFacing: Row['frontFacing']): Row => ({
    id,
    name: id,
    tileCount: 10,
    tileWidthMm: 600,
    tileDepthMm: 1200,
    powerBudgetKw: 9999,
    frontFacing,
  });

  function sampleLayout(): DcLayout {
    return {
      ...withColo(newLayout('l', 'L'), {
        rows: [row('r1', 'west'), row('r2', 'east')],
        aisles: [
          { id: 'c1', kind: 'cold', widthMm: 1200 },
          { id: 'h1', kind: 'hot', widthMm: 1200 },
          { id: 'c2', kind: 'cold', widthMm: 1200 },
        ],
        sequence: ['c1', 'r1', 'h1', 'r2', 'c2'],
        facilities: [
          { ...newFacility('p1', 'pdu', 0, 0), name: 'PDU-1', deviceId: dcPdu.id, rowIds: ['r1', 'r2'] },
          { ...newFacility('p2', 'pdu', 0, 0), name: 'PDU-2', capacityKw: 50, rowIds: ['r2'] },
          { ...newFacility('k1', 'cooling', 0, 0), name: 'CRAH-1', capacityKw: 100, aisleIds: ['h1'] },
        ],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'it', label: 'A1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'pw', label: 'A2' },
        { id: 'b1', rowId: 'r2', startTile: 0, designId: 'it', label: 'B1' },
        { id: 'b2', rowId: 'r2', startTile: 1, designId: 'ch', label: 'B2' },
      ],
    };
  }

  const l = sampleLayout();
  const loads = computeFacilityLoads(lib, designs, l);

  it('computes row demand from max power, excluding power racks and including chillers', () => {
    expect(loads.rowDemandKw.get('r1')).toBe(100);
    expect(loads.rowDemandKw.get('r2')).toBe(105);
  });

  it('splits row demand evenly across feeding PDUs and warns when a PDU exceeds capacity', () => {
    expect(loads.facility.get('p1')).toMatchObject({ loadKw: 100 + 52.5, capacityKw: 300 });
    expect(loads.facility.get('p2')).toMatchObject({ loadKw: 52.5, capacityKw: 50 });
    expect(loads.warnings).toContain('PDU-2: feeds 52.5 kW but max is 50 kW');
  });

  it('prefers explicit facility capacityKw over the referenced device capacity', () => {
    expect(facilityCapacityKw(lib, l.colos[0]!.facilities[0]!)).toBe(300);
    expect(facilityCapacityKw(lib, { ...l.colos[0]!.facilities[0]!, capacityKw: 200 })).toBe(200);
  });

  it('subtracts in-row chiller capacity from hot aisle heat and warns on cooling overload', () => {
    expect(rowHotAisle(l, 'r1')).toBe('h1');
    expect(rowHotAisle(l, 'r2')).toBe('h1');
    expect(loads.aisleChillerKw.get('h1')).toBe(40);
    expect(loads.aisleHeatKw.get('h1')).toBe(100 + 105 - 40);
    expect(loads.warnings).toContain('CRAH-1: cools 165.0 kW but max is 100 kW');
    expect(computeDcMetrics(lib, designs, l).warnings).toContain('CRAH-1: cools 165.0 kW but max is 100 kW');
  });

  it('prunes links to deleted rows and aisles', () => {
    const p = pruneFacilityLinks(withColo(l, { rows: l.colos[0]!.rows.filter((r) => r.id !== 'r2'), aisles: [] }));
    expect(p.colos[0]!.facilities[0]!.rowIds).toEqual(['r1']);
    expect(p.colos[0]!.facilities[2]!.aisleIds).toEqual([]);
  });

  it('normalizes facility deviceId, rowIds, and aisleIds when switching between cooling, pdu, and other', () => {
    const cduDev = device({
      id: 'cdu-110',
      name: 'CDU Sidecar 110kW',
      category: 'cdu',
      cooling: { capacityKw: 110, pumpW: 500 },
    });
    const floorPdu = device({
      id: 'dc-pdu-floor',
      name: 'Floor DC PDU',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const facLib = library({ devices: [cduDev, floorPdu] });

    const coolingFac: Facility = {
      ...newFacility('f1', 'cooling', 0, 0),
      name: 'CRAH',
      deviceId: cduDev.id,
      aisleIds: ['h1'],
    };

    const asPdu = normalizeFacilityForKind(facLib, { ...coolingFac, kind: 'pdu' });
    expect(asPdu.deviceId).toBeUndefined();
    expect(asPdu.aisleIds).toBeUndefined();
    expect(asPdu.rowIds).toBeUndefined();

    const pduFac: Facility = {
      ...asPdu,
      deviceId: floorPdu.id,
      rowIds: ['r1'],
    };
    expect(normalizeFacilityForKind(facLib, pduFac)).toEqual(pduFac);

    const asCooling = normalizeFacilityForKind(facLib, { ...pduFac, kind: 'cooling' });
    expect(asCooling.deviceId).toBeUndefined();
    expect(asCooling.rowIds).toBeUndefined();

    const asOther = normalizeFacilityForKind(facLib, { ...pduFac, kind: 'other', aisleIds: ['h1'] });
    expect(asOther.deviceId).toBeUndefined();
    expect(asOther.rowIds).toBeUndefined();
    expect(asOther.aisleIds).toBeUndefined();
  });

  it('ignores incompatible or Other-kind facility deviceId in facilityCapacityKw, computeDcMetrics, and buildDcBom', () => {
    const cduDev = device({
      id: 'cdu-110',
      name: 'CDU Sidecar 110kW',
      category: 'cdu',
      cooling: { capacityKw: 110, pumpW: 500 },
    });
    const floorPdu = device({
      id: 'dc-pdu-floor',
      name: 'Floor DC PDU',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const facLib = library({ devices: [cduDev, floorPdu] });
    const noDesigns = () => undefined;

    const cduInPdu: Facility = {
      ...newFacility('f1', 'pdu', 0, 0),
      name: 'CRAH',
      deviceId: cduDev.id,
    };
    const cduInOther: Facility = {
      ...newFacility('f2', 'other', 1000, 0),
      name: 'Zone-1',
      deviceId: cduDev.id,
    };
    const pduInCooling: Facility = {
      ...newFacility('f3', 'cooling', 2000, 0),
      name: 'Cool-1',
      deviceId: floorPdu.id,
    };

    const layout: DcLayout = withColo(newLayout('dc-1', 'New DC layout'), {
      rows: [{ id: 'r1', name: 'Row 1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
      aisles: [{ id: 'h1', kind: 'hot', widthMm: 1200 }],
      sequence: ['h1', 'r1'],
      facilities: [cduInPdu, cduInOther, pduInCooling],
    });

    expect(facilityCapacityKw(facLib, cduInPdu)).toBeUndefined();
    expect(facilityCapacityKw(facLib, cduInOther)).toBeUndefined();
    expect(facilityCapacityKw(facLib, pduInCooling)).toBeUndefined();

    const metrics = computeDcMetrics(facLib, noDesigns, layout);
    expect(metrics.typicalW).toBe(0);
    expect(metrics.maxW).toBe(0);
    expect(metrics.weightKg).toBe(0);

    const bomGroups = buildDcBomGroups(facLib, noDesigns, layout);
    expect(bomGroups.dc.facilities).toEqual([]);
    const csv = bomToCsv(buildDcBom(facLib, noDesigns, layout));
    expect(csv).not.toContain(cduDev.name);
    expect(csv).not.toContain(floorPdu.name);
  });
});
