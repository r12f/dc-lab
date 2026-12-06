import { describe, expect, it } from 'vitest';
import { computeRackMetrics } from '../../domain/design/metrics';
import { newPlacement } from '../../domain/design/placement';
import type { ItemVariant } from '../../domain/items/types';
import { crossPairLengths } from '../../domain/layout/cross-cables';
import type { DcLayout } from '../../domain/layout/types';
import { formatPower } from '../../domain/units';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { rackSummary } from './rack-summary';

describe('rackSummary', () => {
  it('re-evaluates rack-rating and supply-capacity warnings against rack maxW plus cross-rack active cable power', () => {
    const aocSku: ItemVariant = {
      id: 'aoc-800g-12w',
      name: 'AOC-800G-12W',
      target: 'cable',
      itemId: 'aoc-800g',
      vendor: 'Acme',
      model: 'AOC-800G-12W',
      specs: { typicalW: 12 },
      properties: {},
    };
    const srv = device({
      id: 'srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });

    const capW = srv.power.maxW + sw.power.maxW + 20;
    const tightRack = rackFrame({ id: 'tight-rack', units: 48, widthMm: 800, maxPowerW: capW });
    const tightPdu = device({
      id: 'tight-pdu',
      name: 'Tight PDU',
      category: 'pdu',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 0, maxW: 0, capacityW: capW },
    });
    const lib = library({
      devices: [srv, sw, tightPdu],
      racks: [tightRack],
      variants: [aocSku],
    });

    const d = rackDesign({
      id: 'd1',
      name: 'GPU Rack',
      templateId: tightRack.id,
      placements: [
        newPlacement('srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('pdu', tightPdu.id, 'PDU1', { kind: 'rack', position: 20, face: 'front' }),
      ],
      crossRack: [5, 6, 7, 8].map((idx) => ({ placementId: 'sw', portRef: `osfp/${idx}` })),
    });
    const designs = (id: string) => (id === d.id ? d : undefined);
    const baseRackM = computeRackMetrics(lib, d);

    const baseLayout: DcLayout = {
      id: 'dc-warn',
      name: 'DC Warn',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
          doors: [],
          aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
          rows: [
            { id: 'r1', name: 'Row 1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west', powerBudgetKw: 50 },
            { id: 'r2', name: 'Row 2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east', powerBudgetKw: 50 },
          ],
          sequence: ['r1', 'hot1', 'r2'],
          trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
          facilities: [],
        },
      ],
      assignments: [
        { id: 'a1', designId: d.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: d.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId: 'aoc-800g',
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
    };
    const len = crossPairLengths(lib, designs, baseLayout).get('a1|a2')!;
    const layout: DcLayout = { ...baseLayout, bomItems: { [`aoc-800g@${len}`]: aocSku.id } };

    expect(rackSummary(lib, designs, layout.assignments[0]!).some((l) => l.startsWith('⚠'))).toBe(false);

    const summary = rackSummary(lib, designs, layout.assignments[0]!, layout);
    expect(summary).toContain(
      `Power ${formatPower(baseRackM.typicalW + 48)} typ / ${formatPower(baseRackM.maxW + 48)} max`,
    );
    expect(summary).toContain(
      `⚠ Max power ${formatPower(baseRackM.maxW + 48)} exceeds rack rating ${formatPower(capW)}`,
    );
    expect(summary).toContain(
      `⚠ Max power ${formatPower(baseRackM.maxW + 48)} exceeds supply capacity ${formatPower(capW)}`,
    );
  });

  it('counts repeated placements in device totals and omits reserved fillers from tooltip lines', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({
      id: 'rep-srv',
      name: 'Acme Compute Server',
      category: 'server',
      repeatable: true,
      height: { units: 1, system: 'RU' },
    });
    const reserved = device({ id: 'reserved', name: 'Empty (Reserved)', category: 'reserved' });
    const lib = library({ devices: [srv, reserved], racks: [frame] });

    const d = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      placements: [
        { ...newPlacement('pl-srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
        { ...newPlacement('pl-rsv', reserved.id, 'RSV1', { kind: 'rack', position: 10, face: 'front' }), repeat: 6 },
      ],
    });

    const lines = rackSummary(lib, (id) => (id === d.id ? d : undefined), {
      id: 'a1',
      rowId: 'r1',
      startTile: 0,
      designId: d.id,
      label: 'R01-01',
    });
    expect(lines).toContain('Units 10/42 · 4 device(s)');
    expect(lines).toContain('  4× Acme Compute Server');
    expect(lines.some((l) => l.includes('Reserved'))).toBe(false);
  });
});
