import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { loadExampleProject } from '../../test/examples';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { parseVirtual } from '../topo/virtual';
import { assignTiles, duplicateRacks, type TileRef } from './assign';
import { COLO_GAP_MM, duplicateColos } from './colos';
import { planCrossCables } from './cross-cables';
import { duplicateElements } from './duplicate';
import { newColo, newFacility, newLayout, newRow } from './factory';
import { floorWarnings } from './floor-plan';
import { synthesizeDcLayoutFromTopo } from './from-topo';
import type { DesignLookup } from './tiles';
import type { Colo, DcLayout } from './types';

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
