import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, layoutDiagram } from './diagram';
import { portLayout, portUse } from './ports';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual } from './virtual';

describe('ports', () => {
  const v = parseVirtual(SAMPLE_TOPOLOGY);
  const t0 = v.groups.find((g) => g.name === 't0')!;

  it('lays out every port of a device: a column per number, a row per lane, the full cage', () => {
    const l = portLayout(t0);
    expect(l.cols).toEqual(['etp1', 'etp2', 'etp3', 'etp4', 'etp5', 'etp6', 'etp7', 'etp8', 'etp9', 'etp10']);
    expect(l.rows).toEqual(['a', 'b', 'c', 'd']);
    expect(l.cells).toHaveLength(40);
    expect(l.cells.find((c) => c.port === 'etp10c')).toEqual({ port: 'etp10c', col: 9, row: 2 });

    const server = portLayout(v.groups.find((g) => g.name === 'server')!);
    expect([server.cols.length, server.rows.length]).toEqual([8, 1]);
  });

  it('fills each pool in order, link specs in topo order', () => {
    const u = portUse(t0, v);
    expect(u.used.get('down')).toBe(16);
    expect(u.used.get('up')).toBe(4);
    expect(['etp9a', 'etp9b', 'etp9c', 'etp9d', 'etp10a'].map((p) => u.owner.get(p))).toEqual([1, 1, 1, 1, undefined]);
  });

  it('lays out compact port grids for breakout lanes on digit-ending port group ids', () => {
    const breakoutTopo = parseVirtual(`schema: dc-lab/topology@1
name: qsfp28-breakout
device_set_groups:
  t0:
    role: tor
    count: 1
    ports:
      down: qsfp28{1-16}{a-d}
`);
    const groupIds = ['qsfp28'];
    const layout = portLayout(breakoutTopo.groups[0], groupIds);
    expect(layout.cols).toHaveLength(16);
    expect(layout.cols[0]).toBe('qsfp281');
    expect(layout.cols[15]).toBe('qsfp2816');
    expect(layout.rows).toEqual(['a', 'b', 'c', 'd']);
    expect(layout.cells).toHaveLength(64);

    const diag = layoutDiagram(breakoutTopo, DEFAULT_OPTIONS, {}, { t0: 'QSFP28 Switch' }, { t0: groupIds });
    expect(diag.boxes[0].grids[0].cols).toHaveLength(16);
  });
});
