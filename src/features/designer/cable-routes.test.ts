import { describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import type { ViewFilter } from '../../domain/design/device-filter';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import { onFace } from '../../domain/rack/side-elements';
import { bodyX, rackGeometry, unitTopY } from '../../drawing/rack-geometry';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { planCable } from '../../domain/design/cable-assign';
import { cableGutter, cableLinks, endpointFace, LANE_MIN, routeCables } from './cable-routes';

describe('elevation cable routing and gutters', () => {
  const mgmtSw = device({
    id: 'sw-mgmt',
    height: { units: 1 },
    psus: { count: 2, inlet: 'C14', ratedW: 300 },
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1, face: 'front' })],
  });
  const repSw = device({
    id: 'rep-sw',
    height: { units: 1 },
    repeatable: true,
    psus: { count: 2, inlet: 'C14', ratedW: 500 },
    ports: [
      portGroup({ id: 'data', formFactor: 'OSFP', count: 32, speedGbps: 800, lanes: 8, face: 'front' }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' }),
    ],
  });
  const gpuSrv = device({
    id: 'gpu-srv',
    category: 'server',
    height: { units: 8 },
    psus: { count: 6, inlet: 'C20', ratedW: 2000 },
    ports: [
      portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' }),
      portGroup({ id: 'bmc', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
      portGroup({ id: 'lom', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
    ],
  });
  const pduH = device({
    id: 'pdu-h',
    category: 'pdu',
    height: { units: 2 },
    ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C19', count: 12, face: 'rear' })],
  });
  const pdu0u = device({
    id: 'pdu-0u',
    category: 'pdu',
    height: { units: 0 },
    ports: [
      portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 12, face: 'front' }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' }),
    ],
  });
  const mpoHousing = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        formFactor: 'MPO-8',
        count: 12,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const frontOnlyPanel = device({
    id: 'front-only-pp',
    category: 'patch-panel',
    depthMm: 150,
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 12, speedGbps: 0, lanes: 2, face: 'front' })],
  });
  const dualFaceSrv = device({
    id: 'dual-face-srv',
    category: 'server',
    height: { units: 2 },
    depthMm: 800,
    psus: { count: 2, inlet: 'C14', ratedW: 800 },
    ports: [
      portGroup({ id: 'fmgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' }),
      portGroup({ id: 'rmgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
    ],
  });
  const onePortTray = device({
    id: 'one-port-tray',
    category: 'server',
    height: { units: 1 },
    repeatable: true,
    psus: { count: 1, inlet: 'C14', ratedW: 600 },
    ports: [portGroup({ id: 'nic', formFactor: 'RJ45', count: 1, speedGbps: 10, lanes: 1, face: 'front' })],
  });

  const lib = library({
    devices: [mgmtSw, repSw, gpuSrv, pduH, pdu0u, mpoHousing, frontOnlyPanel, dualFaceSrv, onePortTray],
  });

  it('routes left and right gutters outside rails and widens channels to keep lanes at least LANE_MIN apart', () => {
    const rack = lib.racks.get('network-42ru-600')!;
    const geo = rackGeometry(rack, 34);
    const d = rackDesign({
      id: 'd',
      templateId: rack.id,
      placements: [
        newPlacement('a', mgmtSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', mgmtSw.id, 'SW2', { kind: 'rack', position: 20, face: 'front' }),
      ],
    });
    for (const route of ['left', 'right'] as const) {
      d.cables = [{ id: route, from: [{ placementId: 'a', portRef: '' }], to: [{ placementId: 'b', portRef: '' }], route, mediaId: 'cat6a', quantity: 1 }];
      const [spine] = routeCables(lib, d, rack, geo)[0]!.paths;
      const x = spine![0]![0];
      if (route === 'left') expect(x).toBeLessThan(geo.originX);
      else expect(x).toBeGreaterThan(geo.originX + geo.railW * 2 + geo.bodyW);
    }
    expect(geo.width - rackGeometry(rack).width).toBe(68);

    const wide = rackDesign({
      id: 'wide',
      templateId: rack.id,
      placements: [newPlacement('a', mgmtSw.id, 'M1', { kind: 'rack', position: 1, face: 'front' })],
    });
    for (let i = 1; i <= 40; i++) {
      wide.placements.push(newPlacement(`x${i}`, mgmtSw.id, `X${i}`, { kind: 'rack', position: i + 1, face: 'front' }));
      wide.cables.push({ id: `c${i}`, from: [{ placementId: 'a', portRef: `rj45/${i}` }], to: [{ placementId: `x${i}`, portRef: 'rj45/1' }], route: 'left', mediaId: 'cat6a', quantity: 1 });
    }
    const gutter = cableGutter(lib, wide, 34);
    expect(gutter).toBeGreaterThan(34);
    const lanes = routeCables(lib, wide, rack, rackGeometry(rack, gutter)).map((r) => r.paths[0]![0]![0]).sort((x, y) => x - y);
    for (let i = 1; i < lanes.length; i++) expect(lanes[i]! - lanes[i - 1]!).toBeGreaterThanOrEqual(LANE_MIN - 1e-9);
  });

  it('bundles same-side runs between the same devices, keeps left/right separate, and separates front vs rear faces', () => {
    const rack = lib.racks.get('network-42ru-600')!;
    const geo = rackGeometry(rack, 34);
    const ep = (p: string, i: number) => ({ placementId: p, portRef: `rj45/${i}` });

    const d = rackDesign({
      id: 'd',
      templateId: rack.id,
      placements: [
        newPlacement('a', mgmtSw.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', mgmtSw.id, 'M2', { kind: 'rack', position: 5, face: 'front' }),
        newPlacement('c', mgmtSw.id, 'M3', { kind: 'rack', position: 9, face: 'front' }),
      ],
    });
    for (let i = 1; i <= 10; i++) d.cables.push({ id: `ab${i}`, from: [ep('a', i)], to: [ep('b', i)], route: 'left', mediaId: 'cat6a', quantity: 1 });
    d.cables.push({ id: 'ba', from: [ep('b', 20)], to: [ep('a', 20)], route: 'left', mediaId: 'cat6a', quantity: 1 });
    d.cables.push({ id: 'y', from: [ep('a', 30)], to: [ep('b', 30), ep('c', 30)], route: 'right', mediaId: 'cat6a', quantity: 1 });
    expect(cableLinks(lib, d).map((l) => [l.placementIds.join('|'), l.route, l.runs.length])).toEqual([['a|b', 'left', 11], ['a|b|c', 'right', 1]]);
    const routed = routeCables(lib, d, rack, geo);
    expect(routed).toHaveLength(2);
    expect(routed.find((r) => r.link.placementIds.length === 3)!.paths).toHaveLength(4);

    const sides = rackDesign({
      id: 'sides',
      templateId: rack.id,
      placements: d.placements.slice(0, 2),
      cables: [
        { id: 'l1', from: [ep('a', 1)], to: [ep('b', 1)], route: 'left', mediaId: 'cat6a', quantity: 1 },
        { id: 'r1', from: [ep('a', 2)], to: [ep('b', 2)], route: 'right', mediaId: 'cat6a', quantity: 1 },
        { id: 'r2', from: [ep('a', 3)], to: [ep('b', 3)], route: 'right', mediaId: 'cat6a', quantity: 1 },
      ],
    });
    expect(cableLinks(lib, sides).map((l) => [l.route, l.runs.length]).sort()).toEqual([['left', 1], ['right', 2]]);

    const frontOnly = rackDesign({
      id: 'faces',
      templateId: rack.id,
      placements: [
        newPlacement('a', mgmtSw.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', mgmtSw.id, 'M2', { kind: 'rack', position: 5, face: 'front' }),
      ],
      cables: [{ id: 'f', from: [ep('a', 1)], to: [ep('b', 1)], route: 'left', mediaId: 'cat6a', quantity: 1 }],
    });
    expect(routeCables(lib, frontOnly, rack, geo, 'front')).toHaveLength(1);
    expect(routeCables(lib, frontOnly, rack, geo, 'rear')).toHaveLength(0);
    frontOnly.placements[1] = { ...frontOnly.placements[1]!, mount: { kind: 'rack', position: 5, face: 'rear' } };
    expect(routeCables(lib, frontOnly, rack, geo, 'front')).toHaveLength(1);
    expect(routeCables(lib, frontOnly, rack, geo, 'rear')).toHaveLength(1);

    const withRearPdu = rackDesign({
      id: 'rear-pdu',
      templateId: rack.id,
      placements: [
        newPlacement('a', mgmtSw.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
      cables: [
        { id: 'm', from: [{ placementId: 'pdu', portRef: 'mgmt/1' }], to: [ep('a', 1)], route: 'left', mediaId: 'cat6a', quantity: 1 },
        { id: 'p', from: [{ placementId: 'pdu', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'a', portRef: 'psu/1' }], route: 'left', mediaId: 'power-c13-c14', quantity: 1 },
      ],
    });
    expect(cableLinks(lib, withRearPdu).map((l) => [l.runs[0]!.id, l.faces.join('+')]).sort()).toEqual([['m', 'front+rear'], ['p', 'rear']]);
    expect(routeCables(lib, withRearPdu, rack, geo, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual(['m', 'p']);
  });

  it('resolves faces, filters, dual-face spills, over-capacity fallbacks, stack overflow, and per-face gutters for Port: any runs', () => {
    const rack = lib.racks.get('network-42ru-600')!;
    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 34);
    const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 34);

    const d1 = rackDesign({
      id: 'd1',
      templateId: rack.id,
      placements: [
        newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pduH.id, 'PDU1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw1', mgmtSw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw2', mgmtSw.id, 'SW2', { kind: 'rack', position: 22, face: 'front' }),
        newPlacement('swRear', mgmtSw.id, 'SW3', { kind: 'rack', position: 24, face: 'rear' }),
      ],
      cables: [
        { id: 'pwr', mediaId: 'power-c19-c20', route: 'left', quantity: 2, from: [{ placementId: 'pdu1', portRef: '' }], to: [{ placementId: 'srv1', portRef: '' }] },
        { id: 'sw-trunk', mediaId: 'cat6a', route: 'left', quantity: 4, from: [{ placementId: 'sw1', portRef: '' }], to: [{ placementId: 'sw2', portRef: '' }] },
        { id: 'sw-rear-cross', mediaId: 'cat6a', route: 'right', quantity: 1, from: [{ placementId: 'sw1', portRef: 'rj45/1' }], to: [{ placementId: 'swRear', portRef: '' }] },
        { id: 'srv-loop', mediaId: 'dac-800g', route: 'right', quantity: 1, from: [{ placementId: 'srv1', portRef: '' }], to: [{ placementId: 'srv1', portRef: '' }] },
      ],
    });
    expect(endpointFace(lib, d1, { placementId: 'srv1', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'pdu1', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'sw1', portRef: '' })).toBeUndefined();
    expect(designIssues(lib, d1).count).toBe(0);
    expect(routeCables(lib, d1, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id).sort()).toEqual(['sw-rear-cross', 'sw-trunk']);
    expect(routeCables(lib, d1, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual(['pwr', 'srv-loop', 'sw-rear-cross']);

    const dDual = rackDesign({
      id: 'd-dual',
      templateId: rack.id,
      placements: [
        newPlacement('dual', dualFaceSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('swA', mgmtSw.id, 'SWA', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('swB', mgmtSw.id, 'SWB', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [{ id: 'c-single', mediaId: 'cat6a', route: 'right', quantity: 1, from: [{ placementId: 'swB', portRef: 'rj45/1' }], to: [{ placementId: 'dual', portRef: '' }] }],
    });
    expect(cableLinks(lib, dDual).map((l) => [l.runs[0]!.id, l.faces.join('+')])).toEqual([['c-single', 'front']]);

    const dSpill = {
      ...dDual,
      cables: [
        { id: 'c-front-bound', mediaId: 'cat6a', route: 'left' as const, quantity: 1, from: [{ placementId: 'swA', portRef: 'rj45/1' }], to: [{ placementId: 'dual', portRef: 'fmgmt/1' }] },
        { id: 'c-spills-rear', mediaId: 'cat6a', route: 'right' as const, quantity: 1, from: [{ placementId: 'swB', portRef: 'rj45/1' }], to: [{ placementId: 'dual', portRef: '' }] },
      ],
    };
    expect(cableLinks(lib, dSpill).map((l) => [l.runs[0]!.id, l.faces.join('+')]).sort()).toEqual([['c-front-bound', 'front'], ['c-spills-rear', 'front+rear']]);
    const hideSwA: ViewFilter = { hiddenDevices: new Set(['swA']), hiddenCables: new Set() };
    expect(routeCables(lib, dSpill, rack, geoFront, 'front', hideSwA).map((r) => r.link.runs[0]!.id)).toEqual(['c-spills-rear']);
    expect(routeCables(lib, dSpill, rack, geoRear, 'rear', hideSwA).map((r) => r.link.runs[0]!.id)).toEqual(['c-spills-rear']);

    const dFaultyBase = rackDesign({
      id: 'd-faulty',
      templateId: rack.id,
      placements: [
        newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pduH.id, 'PDU1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw1', mgmtSw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    });
    const dFaulty = {
      ...dFaultyBase,
      crossRack: toggleCrossRack(dFaultyBase, [{ placementId: 'srv1', portRef: 'bmc/1' }, { placementId: 'srv1', portRef: 'lom/1' }], lib).crossRack,
      cables: [
        { id: 'over-pwr', mediaId: 'power-c19-c20', route: 'left' as const, quantity: 10, from: [{ placementId: 'pdu1', portRef: '' }], to: [{ placementId: 'srv1', portRef: '' }] },
        { id: 'exhausted-mgmt', mediaId: 'cat6a', route: 'right' as const, quantity: 1, from: [{ placementId: 'sw1', portRef: 'rj45/1' }], to: [{ placementId: 'srv1', portRef: '' }] },
      ],
    };
    expect(designIssues(lib, dFaulty).cables.has('over-pwr')).toBe(true);
    expect(designIssues(lib, dFaulty).cables.has('exhausted-mgmt')).toBe(true);
    expect(routeCables(lib, dFaulty, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id)).toEqual(['exhausted-mgmt']);
    expect(routeCables(lib, dFaulty, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual(['exhausted-mgmt', 'over-pwr']);

    const tray = { ...newPlacement('tray', onePortTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 2 };
    const dStack = rackDesign({
      id: 'd-stack',
      templateId: rack.id,
      placements: [tray, newPlacement('sw1', mgmtSw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' })],
      cables: [{ id: 'stack-any', mediaId: 'cat6a', route: 'left', quantity: 2, from: [{ placementId: 'sw1', portRef: '' }], to: [{ placementId: 'tray', portRef: '' }] }],
    });
    expect(cableLinks(lib, dStack)).toMatchObject([{ placementIds: ['sw1', 'tray', 'tray@2'], faces: ['front'] }]);
    expect(routeCables(lib, dStack, rack, geoRear, 'rear')).toHaveLength(0);
    expect(routeCables(lib, dStack, rack, geoFront, 'front')[0]!.paths).toHaveLength(4);

    const dGutter = rackDesign({
      id: 'd-gutter',
      templateId: 'network-48ru-600',
      placements: [
        newPlacement('topSw', mgmtSw.id, 'TOR', { kind: 'rack', position: 48, face: 'front' }),
        newPlacement('pdu', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    for (let i = 1; i <= 12; i++) {
      dGutter.placements.push(newPlacement(`n${i}`, mgmtSw.id, `N${i}`, { kind: 'rack', position: i, face: 'front' }));
      dGutter.cables.push(
        { id: `f-${i}`, mediaId: 'cat6a', route: 'left', quantity: 2, from: [{ placementId: 'topSw', portRef: '' }], to: [{ placementId: `n${i}`, portRef: '' }] },
        { id: `r-${i}`, mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'pdu', portRef: '' }], to: [{ placementId: `n${i}`, portRef: '' }] },
      );
    }
    expect(cableGutter(lib, dGutter, 34)).toBeCloseTo(10 + 12 * LANE_MIN, 5);
  });

  it('routes intra-stack cables between repeated copies and keeps same-device hairpins in the innermost lane', () => {
    const rack = lib.racks.get('network-42ru-600')!;
    const geo = rackGeometry(rack, 34);

    const design = rackDesign({
      id: 'd-rep',
      templateId: rack.id,
      placements: [
        { ...newPlacement('sw', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), repeat: 3 },
        newPlacement('pp', mpoHousing.id, 'PP1', { kind: 'rack', position: 10, face: 'front' }),
      ],
    });
    const c12 = planCable(lib, design, [{ placementId: 'sw', portRef: 'data/1' }], [{ placementId: 'sw@2', portRef: 'data/1' }], 'dac-800g', 'left');
    const c23 = planCable(lib, design, [{ placementId: 'sw@2', portRef: 'data/2' }], [{ placementId: 'sw@3', portRef: 'data/2' }], 'dac-800g', 'left');
    design.cables.push({ id: 'c12', ...c12.runs[0]! }, { id: 'c23', ...c23.runs[0]! });

    expect(cableLinks(lib, design).map((l) => [l.placementIds.join('|'), l.route, l.faces.join('+')])).toEqual([
      ['sw|sw@2', 'left', 'front'],
      ['sw@2|sw@3', 'left', 'front'],
    ]);
    const frontRoutes = routeCables(lib, design, rack, geo, 'front');
    expect(frontRoutes).toHaveLength(2);
    expect(routeCables(lib, design, rack, geo, 'rear')).toHaveLength(0);

    const leftBodyEdge = bodyX(geo);
    const yU1 = unitTopY(geo, rack, 1) + 4;
    const yU2 = unitTopY(geo, rack, 2) + 4;
    const yU3 = unitTopY(geo, rack, 3) + 4;
    const r12 = frontRoutes.find((r) => r.link.key.startsWith('sw|sw@2#'))!;
    expect(r12.paths[0]).toEqual([[r12.paths[0]![0]![0], yU2], [r12.paths[0]![0]![0], yU1]]);
    expect(r12.paths.slice(1).map((pts) => pts[0])).toEqual([[leftBodyEdge, yU1], [leftBodyEdge, yU2]]);
    const r23 = frontRoutes.find((r) => r.link.key.startsWith('sw@2|sw@3#'))!;
    expect(r23.paths[0]).toEqual([[r23.paths[0]![0]![0], yU3], [r23.paths[0]![0]![0], yU2]]);

    const dense = rackDesign({
      id: 'd-dense',
      templateId: rack.id,
      placements: [
        { ...newPlacement('srv', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), repeat: 30 },
        newPlacement('agg', repSw.id, 'TOR1', { kind: 'rack', position: 42, face: 'front' }),
      ],
    });
    for (let k = 0; k < 30; k++) {
      dense.cables.push({
        id: `up-${k + 1}`,
        from: [{ placementId: k === 0 ? 'srv' : `srv@${k + 1}`, portRef: 'data/1' }],
        to: [{ placementId: 'agg', portRef: `data/${k + 1}` }],
        route: 'left',
        mediaId: 'dac-800g',
        quantity: 1,
      });
    }
    const wideGutter = cableGutter(lib, dense, 34);
    expect(wideGutter).toBeGreaterThan(34);
    const denseLanes = routeCables(lib, dense, rack, rackGeometry(rack, wideGutter), 'front').map((r) => r.paths[0]![0]![0]).sort((a, b) => a - b);
    expect(denseLanes).toHaveLength(30);
    for (let i = 1; i < denseLanes.length; i++) expect(denseLanes[i]! - denseLanes[i - 1]!).toBeGreaterThanOrEqual(LANE_MIN - 1e-9);

    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 34);
    const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 34);
    const loopDesign = rackDesign({
      id: 'd-loop',
      templateId: rack.id,
      placements: [
        { ...newPlacement('sw', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), repeat: 3 },
        newPlacement('pp', mpoHousing.id, 'PP1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('fpp', frontOnlyPanel.id, 'PP2', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('pdu', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
      cables: [
        { id: 'sw2-self', from: [{ placementId: 'sw@2', portRef: 'data/1' }], to: [{ placementId: 'sw@2', portRef: 'data/2' }], route: 'left', mediaId: 'dac-800g', quantity: 1 },
        { id: 'sw2-down', from: [{ placementId: 'sw@2', portRef: 'data/3' }], to: [{ placementId: 'sw', portRef: 'data/3' }], route: 'left', mediaId: 'dac-800g', quantity: 1 },
        { id: 'sw2-up', from: [{ placementId: 'sw@2', portRef: 'data/4' }], to: [{ placementId: 'sw@3', portRef: 'data/4' }], route: 'left', mediaId: 'dac-800g', quantity: 1 },
        { id: 'pp-front', from: [{ placementId: 'pp', portRef: 'fc1/1' }], to: [{ placementId: 'pp', portRef: 'fc1/2' }], route: 'right', mediaId: 'mpo8-smf', quantity: 1 },
        { id: 'pp-rear', from: [{ placementId: 'pp', portRef: 'rc1/1' }], to: [{ placementId: 'pp', portRef: 'rc1/2' }], route: 'right', mediaId: 'mpo8-smf', quantity: 1 },
        { id: 'fpp-any', from: [{ placementId: 'fpp', portRef: '' }], to: [{ placementId: 'fpp', portRef: '' }], route: 'right', mediaId: 'lc-smf', quantity: 1 },
        { id: 'pdu-mgmt', from: [{ placementId: 'pdu', portRef: 'mgmt/1' }], to: [{ placementId: 'sw', portRef: 'mgmt/1' }], route: 'left', mediaId: 'cat6a', quantity: 1 },
      ],
    });
    const front = routeCables(lib, loopDesign, rack, geoFront, 'front');
    const rear = routeCables(lib, loopDesign, rack, geoRear, 'rear');
    expect(front.map((r) => r.link.runs[0]!.id).sort()).toEqual(['fpp-any', 'pp-front', 'sw2-down', 'sw2-self', 'sw2-up']);
    expect(rear.map((r) => r.link.runs[0]!.id).sort()).toEqual(['pdu-mgmt', 'pp-rear']);

    const sw2Self = front.find((r) => r.link.runs[0]!.id === 'sw2-self')!;
    const sw2Down = front.find((r) => r.link.runs[0]!.id === 'sw2-down')!;
    const sw2Up = front.find((r) => r.link.runs[0]!.id === 'sw2-up')!;
    expect(sw2Self.paths[0]![0]![0]).toBeLessThan(geoFront.originX);
    expect(sw2Self.paths[0]![0]![0]).toBeGreaterThan(sw2Down.paths[0]![0]![0]);
    expect(sw2Self.paths[0]![0]![0]).toBeGreaterThan(sw2Up.paths[0]![0]![0]);

    const u2Top = unitTopY(geoFront, rack, 2);
    const [selfSpine, selfStubTop, selfStubBottom] = sw2Self.paths;
    expect(selfSpine![1]![1] - selfSpine![0]![1]).toBeGreaterThanOrEqual(8);
    expect(selfStubTop![0]![1]).toBeGreaterThan(u2Top);
    expect(selfStubBottom![0]![1]).toBeLessThan(u2Top + geoFront.unitPx);
  });
});
