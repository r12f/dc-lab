import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { cableSummary, describeEnd, fiberMap } from './fiber-map';
import type { CableMedia } from './types';

const cable = (id: string) => BUILTIN_CATALOG.cableMedia.find((c) => c.id === id)!;

describe('fiberMap and cableSummary', () => {
  it('splits a Y-cable evenly across each leg and formats its summary', () => {
    const media = cable('mmc16-2xmpo8-y-smf');
    const mapped = fiberMap(media);
    expect(mapped.pairs).toEqual([[8, 8]]);
    expect([mapped.unusedA, mapped.unusedB]).toEqual([0, 0]);
    expect(cableSummary(media)).toBe('1x MMC-16M → 2x MPO-8F');
  });

  it('spreads every A connector over every B connector for symmetric and asymmetric shuffles', () => {
    expect(fiberMap(cable('mpo8-4x4-shuffle-smf')).pairs).toEqual([
      [2, 2, 2, 2],
      [2, 2, 2, 2],
      [2, 2, 2, 2],
      [2, 2, 2, 2],
    ]);
    expect(fiberMap(cable('mmc16-2x-to-mpo8-4x-shuffle-smf')).pairs).toEqual([
      [4, 4, 4, 4],
      [4, 4, 4, 4],
    ]);

    const asym = fiberMap(cable('mpo8-4x2-shuffle-smf'));
    expect(asym.links).toHaveLength(16);
    expect(asym.pairs).toEqual([
      [2, 2],
      [2, 2],
      [2, 2],
      [2, 2],
    ]);
  });

  it('lands A connector i at fiber group i of each B connector under polarity A', () => {
    const links = fiberMap({ ...cable('mpo8-4x4-shuffle-smf'), polarity: 'A' }).links;
    const toB3 = links.filter((l) => l.b.connector === 3).map((l) => [l.a.connector, l.b.fiber]);
    expect(toB3).toEqual([
      [1, 1],
      [1, 2],
      [2, 3],
      [2, 4],
      [3, 5],
      [3, 6],
      [4, 7],
      [4, 8],
    ]);
  });

  it('maps a multi-connector straight trunk 1:1 per connector pair', () => {
    const mapped = fiberMap(cable('mpo8-160f-trunk-smf'));
    expect(mapped.links).toHaveLength(160);
    expect(mapped.pairs.every((row, i) => row.every((n, j) => n === (i === j ? 8 : 0)))).toBe(true);
  });

  it('counts unused A fibers on an asymmetric connector harness', () => {
    expect(fiberMap(cable('mmc16-to-mpo8-smf')).unusedA).toBe(8);
  });

  it('reverses fiber positions on the B side under polarity B', () => {
    const links = fiberMap(cable('mpo8-smf')).links;
    expect(links[0]).toEqual({ a: { connector: 1, fiber: 1 }, b: { connector: 1, fiber: 8 } });
  });

  it('formats gendered multi-fiber end descriptions', () => {
    expect(describeEnd({ count: 20, connector: 'MPO-8', gender: 'male' })).toBe('20x MPO-8M');
  });

  it('maps duplex MDC cables to two fiber links and ignores stale shuffle mapping on DACs', () => {
    const mdcCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mdc-smf',
      name: 'MDC duplex SMF patch',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MDC' },
        b: { count: 1, connector: 'MDC' },
      },
    };
    expect(fiberMap(mdcCable).links).toHaveLength(2);

    const staleDac: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'dac-stale-shuffle',
      name: '800G 4x OSFP DAC',
      type: 'copper-dac',
      speedGbps: 800,
      mapping: 'shuffle',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    };
    expect(cableSummary(staleDac)).toBe('4x OSFP → 4x OSFP');
    expect(fiberMap(staleDac).links).toEqual([]);
  });
});
