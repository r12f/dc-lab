import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import {
  allPortRefs,
  cableGroupsOnFace,
  cablePortRefs,
  dataBandwidthGbps,
  deviceSortKey,
  drawOrder,
  faceRows,
  groupCols,
  groupsOnFace,
  normalizePortGroup,
  passThroughPeer,
  portCell,
  portName,
  stackedConnectorRow,
  supportsBreakoutModes,
  supportsProfileSettings,
  withPassThrough,
  withoutPassThroughTwins,
} from './ports';

describe('stackedConnectorRow', () => {
  it('orders stacked-top-down connectors from top to bottom and stacked from bottom to top', () => {
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked-top-down' }, k, 3))).toEqual([0, 1, 2]);
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked' }, k, 3))).toEqual([2, 1, 0]);
  });
});

describe('device bandwidth ordering', () => {
  it('sorts switches by data bandwidth descending while ignoring mgmt and service ports and omitting non-switches', () => {
    const sw115t = device({
      id: 'sw-115t',
      name: 'B Switch',
      category: 'switch',
      ports: [portGroup({ id: 'data', role: 'data', count: 72, speedGbps: 1600, lanes: 8 })],
    });
    const sw115tTie = device({
      id: 'sw-115t-a',
      name: 'A Switch',
      category: 'switch',
      ports: [portGroup({ id: 'data', role: 'data', count: 72, speedGbps: 1600, lanes: 8 })],
    });
    const sw51t = device({
      id: 'sw-51t',
      name: 'Mid Switch',
      category: 'switch',
      ports: [
        portGroup({ id: 'data', role: 'data', count: 64, speedGbps: 800, lanes: 8 }),
        portGroup({ id: 'svc', role: 'service', formFactor: 'SFP28', count: 2, speedGbps: 25, lanes: 1 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
    });
    const srv = device({ id: 'srv-1', category: 'server' });

    const switches = [sw51t, sw115t, sw115tTie];
    const sorted = [...switches].sort((a, b) => deviceSortKey(a)! - deviceSortKey(b)! || a.name.localeCompare(b.name));
    expect(sorted.map((d) => d.id)).toEqual(['sw-115t-a', 'sw-115t', 'sw-51t']);
    expect(dataBandwidthGbps(sw115t)).toBe(115200);
    expect(dataBandwidthGbps(sw51t)).toBe(51200);
    expect(deviceSortKey(srv)).toBeUndefined();
  });
});

describe('port grids, face rows, holes, custom numbers, and mirroring', () => {
  it('splits multi-row pass-through panels into face rows and preserves column-major mirroring on the rear', () => {
    const topGroups = Array.from({ length: 8 }, (_, idx) =>
      portGroup({
        id: `t${idx + 1}`,
        label: `T${idx + 1}`,
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        rows: 6,
        faceRow: 0,
        firstNumber: idx * 18 + 1,
        passThrough: { rearId: `rt${idx + 1}`, rearLabel: `RT${idx + 1}`, rearCableGender: 'female' },
      }),
    );
    const bottomGroups = Array.from({ length: 8 }, (_, idx) =>
      portGroup({
        id: `b${idx + 1}`,
        label: `B${idx + 1}`,
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        rows: 6,
        faceRow: 1,
        firstNumber: 144 + idx * 18 + 1,
        passThrough: { rearId: `rb${idx + 1}`, rearLabel: `RB${idx + 1}`, rearCableGender: 'female' },
      }),
    );
    const housing = withPassThrough(
      device({ id: 'housing-288', category: 'patch-panel', ports: [...topGroups, ...bottomGroups] }),
    );

    for (const face of ['front', 'rear'] as const) {
      const rows = faceRows(groupsOnFace(housing, face));
      expect(rows.map((r) => r.length)).toEqual([8, 8]);
      expect(rows.flat().reduce((n, g) => n + g.count, 0)).toBe(288);
    }

    const g = groupsOnFace(housing, 'front')[0]!;
    expect(groupCols(g)).toBe(3);
    expect([0, 5, 6, 17].map((i) => portCell(g, i))).toEqual([
      { col: 0, row: 0 },
      { col: 0, row: 5 },
      { col: 1, row: 0 },
      { col: 2, row: 5 },
    ]);
    expect([1, 18].map((i) => portName(g, i))).toEqual(['1', '18']);
    const bottom = faceRows(groupsOnFace(housing, 'front'))[1]!;
    expect(portName(bottom[0]!, 1)).toBe('145');
    expect(portName(bottom[7]!, 18)).toBe('288');

    const rear = groupsOnFace(housing, 'rear')[0]!;
    expect(rear.rightToLeft).toBe(true);
    expect(groupCols(rear)).toBe(3);
    expect(portCell(rear, 0).col).toBe(2);
  });

  it('skips empty hole cells in column-major grids and falls back to plain column-major without holes', () => {
    const withHoles = portGroup({
      id: 'm1',
      label: 'M1',
      formFactor: 'MMC-16',
      count: 20,
      speedGbps: 0,
      lanes: 16,
      rows: 6,
      holes: [2, 3, 4, 5],
    });
    expect([0, 1].map((i) => portCell(withHoles, i))).toEqual([
      { col: 0, row: 0 },
      { col: 0, row: 1 },
    ]);
    expect(portCell(withHoles, 2)).toEqual({ col: 1, row: 0 });
    expect(portCell(withHoles, 19)).toEqual({ col: 3, row: 5 });
    expect(groupCols(withHoles)).toBe(4);

    const dense = { ...withHoles, holes: undefined, count: 12 };
    expect(portCell(dense, 7)).toEqual({ col: 1, row: 1 });
    expect(groupCols(dense)).toBe(2);
  });

  it('lays out row-major bottom-up cassettes with two-level sub-port names', () => {
    const cassette = (firstNumber: number, subPorts: number) =>
      portGroup({
        id: 'c',
        label: 'C',
        formFactor: 'MPO-8',
        count: 6 * subPorts,
        speedGbps: 0,
        lanes: 8,
        rows: 6,
        fill: 'row-major',
        bottomUp: true,
        subPorts,
        firstNumber,
      });

    const g = cassette(1, 4);
    expect(groupCols(g)).toBe(4);
    expect([1, 2, 3, 4, 5].map((i) => portCell(g, i - 1))).toEqual([
      { col: 0, row: 5 },
      { col: 1, row: 5 },
      { col: 2, row: 5 },
      { col: 3, row: 5 },
      { col: 0, row: 4 },
    ]);
    expect(portCell(g, 23)).toEqual({ col: 3, row: 0 });
    expect([1, 4, 5, 24].map((i) => portName(g, i))).toEqual(['1A', '1D', '2A', '6D']);
    expect([1, 36].map((i) => portName(cassette(7, 6), i))).toEqual(['7A', '12F']);
    expect(portName({ ...cassette(1, 1), subPorts: undefined, firstNumber: undefined }, 3)).toBe('3');
  });

  it('uses custom portNumbers with firstNumber offset and falls back to fill order without portNumbers', () => {
    const m1 = portGroup({
      id: 'm1',
      formFactor: 'MMC-16',
      count: 10,
      speedGbps: 0,
      lanes: 16,
      rows: 3,
      holes: [1, 2],
      firstNumber: 1,
      portNumbers: [10, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
    const m2 = { ...m1, id: 'm2', firstNumber: 11 };

    const topLeft = Array.from({ length: m1.count }, (_, i) => i + 1).find((n) => {
      const cell = portCell(m1, n - 1);
      return cell.col === 0 && cell.row === 0;
    })!;
    expect(portName(m1, topLeft)).toBe('10');
    expect(portName(m2, topLeft)).toBe('20');
    expect(Array.from({ length: 10 }, (_, i) => portName(m1, i + 1))).toEqual([
      '10',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
    ]);
    expect(portName(portGroup({ firstNumber: 11 }), 3)).toBe('13');
  });

  it('mirrors rightToLeft columns and reverses mirrored rear groups in drawOrder', () => {
    const rear = portGroup({ id: 'p', formFactor: 'MMC-16', count: 4, speedGbps: 0, lanes: 0, face: 'rear' });
    expect([0, 1, 2, 3].map((i) => portCell(rear, i).col)).toEqual([0, 1, 2, 3]);
    expect([0, 1, 2, 3].map((i) => portCell({ ...rear, rightToLeft: true }, i).col)).toEqual([3, 2, 1, 0]);

    const panel = withPassThrough(
      device({
        id: 'panel-4m',
        category: 'patch-panel',
        ports: [1, 2, 3, 4].map((n) =>
          portGroup({
            id: `fm${n}`,
            label: `M${n}`,
            formFactor: 'MMC-16',
            count: 10,
            speedGbps: 0,
            lanes: 16,
            passThrough: { rearId: `rm${n}`, rearLabel: `Rear M${n}`, rearCableGender: 'female' },
          }),
        ),
      }),
    );
    expect(drawOrder(cableGroupsOnFace(panel, 'rear')).map((g) => g.id)).toEqual(['rm4', 'rm3', 'rm2', 'rm1']);
    expect(drawOrder(cableGroupsOnFace(panel, 'front')).map((g) => g.id)).toEqual(['fm1', 'fm2', 'fm3', 'fm4']);
  });
});

describe('pass-through twins, breakout mode support, and normalization', () => {
  it('derives mirrored rear twins in Library, resolves peers both ways, and strips twins on demand', () => {
    const panel = device({
      id: 'panel-pt',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'M1 1-10',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          portNumbers: [10, 1, 2, 3, 4, 5, 6, 7, 8, 9],
          passThrough: { rearId: 'rm1', rearLabel: 'Rear M1 1-10', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({ devices: [panel] });
    const resolved = lib.devices.get('panel-pt')!;
    const fm1 = resolved.ports.find((g) => g.id === 'fm1')!;
    const rm1 = resolved.ports.find((g) => g.id === 'rm1')!;

    expect(rm1).toMatchObject({
      face: 'rear',
      rightToLeft: true,
      cableGender: 'female',
      passThroughOf: 'fm1',
      count: fm1.count,
      portNumbers: fm1.portNumbers,
      label: 'Rear M1 1-10',
    });
    expect(passThroughPeer(resolved, 'fm1/7')).toBe('rm1/7');
    expect(passThroughPeer(resolved, 'rm1/7')).toBe('fm1/7');
    expect(withPassThrough(resolved)).toBe(resolved);
    expect(withoutPassThroughTwins(resolved).ports.some((g) => g.passThroughOf)).toBe(false);
    expect(resolved.ports.map((g) => supportsProfileSettings(g))).toEqual([false, false]);
  });

  it('disambiguates colliding and blank pass-through rearIds in withPassThrough', () => {
    const clash = device({
      id: 'pp-clash',
      category: 'patch-panel',
      ports: [
        portGroup({ id: 'ports', label: 'PORTS', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 1, passThrough: { rearId: 'rear' } }),
        portGroup({ id: 'ports-2', label: 'PORTS-2', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 1, passThrough: { rearId: 'rear' } }),
      ],
    });
    const expanded = withPassThrough(clash);
    const ids = expanded.ports.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['ports', 'ports-2', 'rear', 'rear-2']);
    expect(passThroughPeer(clash, 'ports/3')).toBe('rear/3');
    expect(passThroughPeer(clash, 'ports-2/3')).toBe('rear-2/3');
    expect(passThroughPeer(expanded, 'rear-2/3')).toBe('ports-2/3');

    const blankRear = { ...clash, ports: [{ ...clash.ports[0]!, passThrough: { rearId: '' } }] };
    expect(withPassThrough(blankRear).ports.map((g) => g.id)).toEqual(['ports', 'ports-r']);
  });

  it('strips breakout modes and heatSink on non-pluggable groups in normalizePortGroup', () => {
    expect(supportsBreakoutModes({ role: 'data', formFactor: 'QSFP28' })).toBe(true);
    expect(supportsBreakoutModes({ role: 'data', formFactor: 'MMC-16', opticalEngine: 'cpo' })).toBe(true);
    expect(supportsBreakoutModes({ role: 'data', formFactor: 'LC', opticalEngine: undefined })).toBe(false);
    expect(supportsBreakoutModes({ role: 'mgmt', formFactor: 'RJ45' })).toBe(false);
    expect(supportsBreakoutModes({ role: 'outlet', formFactor: 'C13' })).toBe(false);

    const mgmtFromCage = normalizePortGroup({
      id: 'ports',
      label: 'PORTS',
      role: 'mgmt',
      formFactor: 'RJ45',
      count: 1,
      speedGbps: 1,
      lanes: 1,
      face: 'front',
      rows: 1,
      breakoutModes: ['4x25G'],
      heatSink: 'RHS',
    });
    expect(mgmtFromCage.breakoutModes).toEqual([]);
    expect(mgmtFromCage.heatSink).toBeUndefined();
  });
});

describe('cablePortRefs', () => {
  it('appends psu/1..n for cordable PSUs while keeping allPortRefs data-only and omitting busbar PSUs', () => {
    const srv = device({
      id: 'srv-c14',
      category: 'server',
      psus: { count: 2, inlet: 'C14', ratedW: 1200 },
      ports: [
        portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
    });
    const dataOnly = allPortRefs(srv);
    expect(dataOnly).not.toContain('psu/1');
    expect(cablePortRefs(srv)).toEqual([...dataOnly, 'psu/1', 'psu/2']);

    const busbarDev = { ...srv, psus: { count: 1, inlet: 'Busbar 48V', ratedW: 12000 } };
    expect(cablePortRefs(busbarDev)).toEqual(dataOnly);
  });
});
