import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { newPlacement } from '../design/placement';
import { assignTiles } from './assign';
import { applicableCrossCables, cableFibers, clipStart, crossCableWarnings, crossRackLayout, crossRoute, crossTraces, estimateRackPairLengthM, planCrossCables, pruneCrossCables, traceBundles } from './cross-cables';
import { newLayout, withColo } from './factory';
import { computeFloorPlan } from './floor-plan';
import { addRowAfter } from './insert';
import { buildDcBom, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { newSideElement } from '../rack/side-elements';

describe('cross-rack cable planning and BOM deduction', () => {
  it('plans breakout DAC and backward-compatible cage DAC across racks and deducts shared unwired port cables', () => {
    const frame = rackFrame({ id: 'rack-48', units: 48 });
    const qsfpddSwitch = device({
      id: 'sw-qsfpdd',
      ports: [
        portGroup({
          id: 'qsfpdd',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 400,
          lanes: 8,
          breakoutModes: ['1x400G', '2x200G'],
        }),
      ],
    });
    const qsfp28Switch = device({
      id: 'sw-qsfp28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const qsfp56Server = device({
      id: 'srv-qsfp56',
      category: 'server',
      height: { units: 2 },
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP56', count: 2, speedGbps: 200, lanes: 4 })],
    });
    const qsfp112Tray = device({
      id: 'tray-qsfp112',
      category: 'server',
      ports: [
        portGroup({
          id: 'fe',
          formFactor: 'QSFP112',
          count: 4,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['1x400G', '1x200G', '1x100G'],
        }),
      ],
    });
    const lib = library({
      devices: [qsfpddSwitch, qsfp28Switch, qsfp56Server, qsfp112Tray],
      racks: [frame],
    });

    const rackSw = rackDesign({
      id: 'r-sw',
      name: 'Switch Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '2x200G', reach: '' } },
        },
        newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 44, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'sw1', portRef: 'qsfpdd/1' },
        { placementId: 'sw2', portRef: 'qsfp28/1' },
      ],
    });

    const rackSrv = rackDesign({
      id: 'r-srv',
      name: 'Server Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('srv1', qsfp56Server.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { nic: { reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' } },
        },
        {
          ...newPlacement('srv2', qsfp112Tray.id, 'SRV2', { kind: 'rack', position: 14, face: 'front' }),
          groupSettings: { fe: { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' } },
        },
      ],
      crossRack: [
        { placementId: 'srv1', portRef: 'nic/1' },
        { placementId: 'srv1', portRef: 'nic/2' },
        { placementId: 'srv2', portRef: 'fe/1' },
      ],
    });

    const srvBom = buildRackBom(lib, rackSrv);
    expect(srvBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')?.qty).toBe(1);
    expect(srvBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(4);
    const srvTreeLines = treeLines(buildRackBomTree(lib, rackSrv));
    expect(srvTreeLines.find((l) => l.itemTypeId === 'dac-400g-qsfpdd-2x200g')?.qty).toBe(1);

    const designs = (id: string) => (id === rackSw.id ? rackSw : id === rackSrv.id ? rackSrv : undefined);
    const layout = {
      ...withColo(newLayout('dc1', 'Hall 1'), {
        rows: [
          {
            id: 'r1',
            name: 'Row 1',
            tileCount: 8,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 200,
            frontFacing: 'east' as const,
          },
        ],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a-sw', rowId: 'r1', startTile: 0, designId: rackSw.id, label: 'Row1-01' },
        { id: 'a-srv', rowId: 'r1', startTile: 1, designId: rackSrv.id, label: 'Row1-02' },
      ],
    };

    const xSwQdd1 = { assignmentId: 'a-sw', placementId: 'sw1', portRef: 'qsfpdd/1' };
    const xSrvNic1 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/1' };
    const xSrvNic2 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/2' };
    const xSrv2Fe1 = { assignmentId: 'a-srv', placementId: 'srv2', portRef: 'fe/1' };
    const xSw2P1 = { assignmentId: 'a-sw', placementId: 'sw2', portRef: 'qsfp28/1' };

    expect(applicableCrossCables(lib, designs, layout, [xSwQdd1], [xSrvNic1, xSrvNic2]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1]).map((c) => c.id)).toEqual([
      'aoc-100g',
      'dac-100g',
    ]);

    const crossBreakout = planCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1], 'dac-400g-qsfpdd-2x200g');
    expect(crossBreakout.error).toBeUndefined();
    expect(crossBreakout.cables).toEqual([
      { mediaId: 'dac-400g-qsfpdd-2x200g', from: [xSwQdd1], to: [xSrvNic1, xSrvNic2] },
    ]);

    const crossDac100 = planCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1], 'dac-100g');
    expect(crossDac100.error).toBeUndefined();
    expect(crossDac100.cables).toHaveLength(1);

    const wiredLayout = {
      ...layout,
      crossCables: [
        { id: 'xc1', ...crossBreakout.cables[0]! },
        { id: 'xc2', ...crossDac100.cables[0]! },
      ],
    };
    const dcBom = buildDcBom(lib, designs, wiredLayout);
    expect(dcBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')).toBeUndefined();
    expect(dcBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(3);
    expect(dcBom.filter((l) => l.notes.includes('cross-rack')).map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['dac-100g', 1],
      ['dac-400g-qsfpdd-2x200g', 1],
    ]);
  });

  it('keeps compatible cables selectable on count mismatch or occupied ports and supports reverse asymmetric shuffles', () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const qsfp28Switch = device({
      id: 'sw-q28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
    });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [qsfp28Switch, osfpSwitch], racks: [frame] });

    const markedCross = rackDesign({
      id: 'd-q28',
      templateId: frame.id,
      placements: [newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' })],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw2', portRef: `qsfp28/${i}` })),
    });
    const lookup = (id: string) => (id === markedCross.id ? markedCross : undefined);
    const rowRes = addRowAfter(newLayout('dc-q28', 'Hall 1'));
    const assigned = assignTiles(
      lib,
      lookup,
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 3 },
      ],
      markedCross.id,
    ).layout;
    const [rA, rB] = assigned.assignments;
    const xEnd = (assignmentId: string, idx: number) => ({
      assignmentId,
      placementId: 'sw2',
      portRef: `qsfp28/${idx}`,
    });

    expect(
      applicableCrossCables(lib, lookup, assigned, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 1)]).map(
        (m) => m.id,
      ),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(lib, lookup, assigned, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 1)], 'aoc-100g').error,
    ).toBe('2 cable(s) on A but 1 on B');

    const withCrossCable: DcLayout = {
      ...assigned,
      crossCables: [{ id: 'xc1', mediaId: 'aoc-100g', from: [xEnd(rA!.id, 1)], to: [xEnd(rB!.id, 1)] }],
    };
    expect(
      applicableCrossCables(lib, lookup, withCrossCable, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 2)]).map(
        (m) => m.id,
      ),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(lib, lookup, withCrossCable, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 2)], 'aoc-100g')
        .error,
    ).toBe('qsfp28/1 already has a cable');

    const mpoCross = rackDesign({
      id: 'd-mpo',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('a', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
    });
    const mpoLookup = (id: string) => (id === mpoCross.id ? mpoCross : undefined);
    const mpoLayout: DcLayout = {
      ...assigned,
      assignments: assigned.assignments.map((a) => ({ ...a, designId: mpoCross.id })),
    };
    const revShuffle = planCrossCables(
      lib,
      mpoLookup,
      mpoLayout,
      [1, 2].map((i) => ({ assignmentId: rA!.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      'mpo8-4x2-shuffle-smf',
    );
    expect(revShuffle.error).toBeUndefined();
    expect(revShuffle.cables).toHaveLength(1);
  });
});

describe('cross-rack cabling', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '4x100G'] })],
  });
  const lib = library({ devices: [swOsfp, swQsfpdd] });

  it('flags cross-rack cables exceeding maxLengthM, consolidates duplicates, and clears on longer-reach cables', () => {
    const rack = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    rack.crossRack = toggleCrossRack(
      rack,
      [{ placementId: 'sw1', portRef: 'osfp/3' }, { placementId: 'sw1', portRef: 'osfp/4' }],
      lib,
    ).crossRack;

    const designs = (id: string) => (id === rack.id ? rack : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'Hall 1'));
    const rowId = baseRow.id!;
    const layout: DcLayout = {
      ...withColo(baseRow.layout, {
        rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)),
      }),
      assignments: [
        { id: 'r2', rowId, startTile: 1, designId: rack.id, label: 'Row1-02' },
        { id: 'r16', rowId, startTile: 15, designId: rack.id, label: 'Row1-16' },
      ],
    };

    expect(estimateRackPairLengthM(lib, designs, layout, 'r2', 'r16')).toBe(13);
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/3' }],
      'dac-800g',
    );
    expect(planned.error).toBeUndefined();

    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
    expect(crossCableWarnings(lib, designs, wired)).toEqual(['Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m']);
    expect(computeDcMetrics(lib, designs, wired).warnings).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');
    expect(crossTraces(lib, designs, wired)[0]?.hasOverLength).toBe(true);

    const dualDac: DcLayout = {
      ...wired,
      crossCables: [
        ...wired.crossCables!,
        {
          id: 'xc-2',
          mediaId: 'dac-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/4' }],
          to: [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/4' }],
        },
      ],
    };
    expect(crossCableWarnings(lib, designs, dualDac)).toEqual(['Row1-02 ↔ Row1-16: 2× 800G OSFP DAC length 13 m exceeds max 2 m']);

    const aocLayout: DcLayout = { ...layout, crossCables: [{ id: 'xc-aoc', ...planned.cables[0]!, mediaId: 'aoc-800g' }] };
    expect(crossCableWarnings(lib, designs, aocLayout)).toEqual([]);
    expect(crossTraces(lib, designs, aocLayout)[0]?.hasOverLength).toBeUndefined();
  });

  it('flags cross-rack fiber runs exceeding transceiver reachM and clears when upgraded to longer-reach optics', () => {
    const mmf12 = BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'mpo12-mmf')!;
    const srOptic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xsr4-ihs')!;
    const drOptic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;

    const srRack = rackDesign({
      id: 'sr-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xSR4', opticId: srOptic.id } } },
      ],
    });
    srRack.crossRack = toggleCrossRack(
      srRack,
      [{ placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      lib,
    ).crossRack;

    const designs = (id: string) => (id === srRack.id ? srRack : undefined);
    const baseRow = addRowAfter(newLayout('dc-sr', 'Pod Hall'));
    const rowId = baseRow.id!;
    const wideHall: DcLayout = {
      ...withColo(baseRow.layout, {
        room: { widthMm: 20000, depthMm: 80000 },
        whitespace: { x: 2000, y: 2000, widthMm: 16000, depthMm: 75000 },
        rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 110 } : r)),
      }),
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: srRack.id, label: 'Row1-01' },
        { id: 'r2', rowId, startTile: 100, designId: srRack.id, label: 'Row1-101' },
      ],
    };
    const routeM = estimateRackPairLengthM(lib, designs, wideHall, 'r1', 'r2')!;
    expect(routeM).toBeGreaterThan(srOptic.reachM!);

    const planned = planCrossCables(
      lib,
      designs,
      wideHall,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      mmf12.id,
    );
    expect(planned.error).toBeUndefined();
    const wiredSr: DcLayout = { ...wideHall, crossCables: planned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };

    const expected = `Row1-01 ↔ Row1-101: 2× ${mmf12.name} length ${routeM} m exceeds ${srOptic.name} max reach ${srOptic.reachM} m`;
    expect(crossCableWarnings(lib, designs, wiredSr)).toEqual([expected]);
    expect(computeDcMetrics(lib, designs, wiredSr).warnings).toContain(expected);
    expect(crossTraces(lib, designs, wiredSr)[0]?.hasOverLength).toBe(true);

    const drRack: RackDesign = {
      ...srRack,
      placements: srRack.placements.map((p) => ({ ...p, groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4+', opticId: drOptic.id } } })),
    };
    const wiredDr: DcLayout = { ...wideHall, crossCables: wiredSr.crossCables!.map((c) => ({ ...c, mediaId: 'mpo12-smf' })) };
    expect(crossCableWarnings(lib, (id) => (id === drRack.id ? drRack : undefined), wiredDr)).toEqual([]);
    expect(crossTraces(lib, (id) => (id === drRack.id ? drRack : undefined), wiredDr)[0]?.hasOverLength).toBeUndefined();
  });

  it('prunes cross-rack cables only when an endpoint reach change breaks fiber compatibility', () => {
    const mkRack = (id: string, reach: string, mode?: string) =>
      rackDesign({
        id,
        templateId: 'network-42ru-600',
        placements: [
          { ...newPlacement('sw', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { qsfpdd: { reach, ...(mode ? { mode } : {}) } } },
        ],
        crossRack: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
      });
    const rB = mkRack('rb', 'DR4');
    const row = addRowAfter(newLayout('l', 'L'));
    const layout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'a1', rowId: row.id!, startTile: 0, designId: 'ra', label: 'Row1-01' },
        { id: 'a2', rowId: row.id!, startTile: 1, designId: 'rb', label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-smf',
          mediaId: 'mpo12-smf',
          from: [{ assignmentId: 'a1', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
          to: [{ assignmentId: 'a2', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    };

    const rA4x100 = mkRack('ra', 'DR4', '4x100G');
    expect(pruneCrossCables((id) => (id === 'ra' ? rA4x100 : rB), layout, lib).crossCables).toHaveLength(1);
    const rAMmf = mkRack('ra', 'SR4');
    expect(pruneCrossCables((id) => (id === 'ra' ? rAMmf : rB), layout, lib).crossCables).toEqual([]);
  });

  it('places cross-rack connectors on their physical rack faces for rear-mounted and single-face side-element devices', () => {
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const holderFront = { ...newSideElement('holder-l', 'patch-panel-holder', 'left', { depthMm: 1200, units: 48 }), faces: 'front' as const };
    const customRack = rackFrame({
      ...structuredClone(base),
      id: 'rack-mixed-orientations',
      kind: 'server',
      sideElements: [
        ...base.sideElements.map((el) => {
          if (el.id === 'pdu-bay-l') return { ...el, faces: 'front' as const };
          if (el.id === 'pdu-bay-r') return { ...el, faces: 'rear' as const };
          return el;
        }),
        holderFront,
      ],
    });
    const repSrv = device({
      id: 'rep-srv',
      category: 'server',
      height: { units: 2 },
      repeatable: true,
      psus: { count: 2, inlet: 'C14', ratedW: 800 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'front' })],
    });
    const passPanel = device({
      id: 'pp-pass',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'mpo',
          formFactor: 'MPO-12',
          count: 4,
          speedGbps: 0,
          lanes: 12,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const sidepodPanel = device({ ...passPanel, id: 'spp-pass', category: 'sidepod-patch-panel' });
    const pdu0u = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
    });
    const faceLib = library({ devices: [repSrv, passPanel, sidepodPanel, pdu0u], racks: [customRack] });

    const baseDesign = rackDesign({
      id: 'd-mixed',
      templateId: customRack.id,
      placements: [
        { ...newPlacement('srv', repSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 2 },
        newPlacement('fh-rail', passPanel.id, 'FH1', { kind: 'rack', position: 45, face: 'rear' }),
        newPlacement('fh-holder', passPanel.id, 'FH2', { kind: 'side', elementId: 'holder-l', slot: 1 }),
        newPlacement('spp3', sidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pdu-f', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', pdu0u.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      ],
    });
    const design: RackDesign = {
      ...baseDesign,
      crossRack: toggleCrossRack(
        baseDesign,
        [
          { placementId: 'srv', portRef: 'psu/1' },
          { placementId: 'srv@2', portRef: 'qsfp28/1', connector: 1 },
          { placementId: 'fh-rail', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'fh-holder', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pdu-f', portRef: 'bank-a/1' },
          { placementId: 'pdu-r', portRef: 'bank-a/1' },
        ],
        faceLib,
      ).crossRack,
    };

    const byLabel = new Map(crossRackLayout(faceLib, design).map((d) => [d.placement.label, d.faces.map((f) => f.face)]));
    expect(byLabel.get('SRV1')).toEqual(['front']);
    expect(byLabel.get('SRV2')).toEqual(['rear']);
    expect(byLabel.get('FH1')).toEqual(['front']);
    expect(byLabel.get('FH2')).toEqual(['front']);
    expect(byLabel.get('SPP3')).toEqual(['front', 'rear']);
    expect(byLabel.get('PDU1')).toEqual(['front']);
    expect(byLabel.get('PDU2')).toEqual(['rear']);
  });
});

const layout: DcLayout = {
  id: 'l',
  name: 'L',
  assignments: [],
  colos: [
    {
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: { widthMm: 20000, depthMm: 20000 },
      whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
      facilities: [],
      doors: [],
      rows: [
        { id: 'r1', name: 'R1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
        { id: 'r2', name: 'R2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'east' },
      ],
      aisles: [{ id: 'h', kind: 'hot', widthMm: 1200 }],
      sequence: ['r1', 'h', 'r2'],
      trays: [
        { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
        { id: 't2', kind: 'data', widthMm: 300, floating: true, fromId: 'r1', toId: 'r2', y: 4000 },
        { id: 'p', kind: 'power', widthMm: 300, overId: 'h', offsetMm: 400 },
      ],
    },
  ],
};

describe('cross-rack cable routing and layout', () => {
  const plan = computeFloorPlan(layout);

  it('enters the nearest tray, follows it orthogonally, and exits nearest the destination', () => {
    const a = { x: 1600, y: 1300 };
    const b = { x: 4000, y: 6700 };
    const pts = crossRoute(layout, plan, a, b);
    expect(pts[0]).toEqual(a);
    expect(pts[pts.length - 1]).toEqual(b);
    for (let i = 1; i < pts.length; i++) {
      expect(pts[i]!.x === pts[i - 1]!.x || pts[i]!.y === pts[i - 1]!.y).toBe(true);
    }
    expect(pts.some((p) => p.x === 2800)).toBe(true);
  });

  it('enters the aisle tray beside the row even when a floating tray runs over the rack', () => {
    const pts = crossRoute(layout, plan, { x: 1600, y: 4150 }, { x: 4000, y: 9700 });
    expect(pts[1]).toEqual({ x: 2800, y: 4150 });
    expect(pts.every((p) => p.y === 4150 || p.x === 2800 || p.y === 9700)).toBe(true);
  });

  it('connects aisle trays through a perpendicular cross-aisle tray', () => {
    const l: DcLayout = withColo(layout, {
      rows: [
        ...layout.colos[0]!.rows,
        { id: 'r3', name: 'R3', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
      ],
      aisles: [
        { id: 'h', kind: 'hot', widthMm: 1200 },
        { id: 'c', kind: 'cold', widthMm: 1200 },
        { id: 'x', kind: 'cold', widthMm: 1800, cross: true },
      ],
      sequence: ['x', 'r1', 'h', 'r2', 'c', 'r3'],
      trays: [
        { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
        { id: 't3', kind: 'data', widthMm: 300, overId: 'c' },
        { id: 'tx', kind: 'data', widthMm: 300, overId: 'x' },
      ],
    });
    const p = computeFloorPlan(l);
    const xMid = 1000 + 1800 / 2;
    const pts = crossRoute(l, p, { x: 1600, y: 5000 }, { x: 6400, y: 5000 });
    expect(pts.some((q) => q.y === xMid && q.x === 2800)).toBe(true);
    expect(pts.some((q) => q.y === xMid && q.x === 5200)).toBe(true);
  });

  it('switches between floating and aisle trays at their crossing', () => {
    const withoutAisleTray = withColo(layout, { trays: layout.colos[0]!.trays.filter((t) => t.id !== 't1') });
    const pts = crossRoute(
      withColo(withoutAisleTray, {
        trays: [...withoutAisleTray.colos[0]!.trays, { id: 'tb', kind: 'data' as const, widthMm: 300, overId: 'h' }],
      }),
      plan,
      { x: 1600, y: 4150 },
      { x: 4000, y: 9700 },
    );
    expect(pts).toContainEqual({ x: 2800, y: 4150 });
  });

  it('falls back to a straight line when no trays exist', () => {
    const pts = crossRoute(withColo(layout, { trays: [] }), plan, { x: 0, y: 0 }, { x: 10, y: 10 });
    expect(pts).toEqual([{ x: 0, y: 0 }, { x: 10, y: 10 }]);
  });

  it('counts fibers from fiberCount or from end connector fiber specs', () => {
    expect(cableFibers({ fiberCount: 160 } as never)).toBe(160);
    expect(cableFibers({ ends: { a: { count: 2, connector: 'MPO-8', fibers: 8 } } } as never)).toBe(16);
  });

  it('lays out a patch-panel rear face right to left across all modules', () => {
    const housing = device({
      id: 'housing-mmc',
      category: 'patch-panel',
      ports: [1, 2, 3, 4].map((n) =>
        portGroup({
          id: `fm${n}`,
          label: `FM${n}`,
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: `rm${n}`, rearLabel: `RM${n}`, rearCableGender: 'female' },
        }),
      ),
    });
    const frame = rackFrame({ id: 'rack-1' });
    const lib = library({ devices: [housing], racks: [frame] });
    const design = rackDesign({
      id: 'd',
      name: 'D',
      abbr: 'D',
      templateId: frame.id,
      placements: [
        {
          id: 'fh',
          deviceId: housing.id,
          label: 'FH1',
          mount: { kind: 'rack', position: 1, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm2/1', connector: 1 }],
    });
    const [dev] = crossRackLayout(lib, design);
    expect(dev!.faces.map((f) => f.face)).toEqual(['rear']);
    expect(dev!.faces[0]!.groups.map((g) => [g.group.id, g.ports.size])).toEqual([
      ['rm4', 0],
      ['rm3', 0],
      ['rm2', 1],
      ['rm1', 0],
    ]);
  });

  it('clips a trace start to the rack edge instead of its centre', () => {
    const box = { x: 0, y: 0, widthMm: 1200, depthMm: 600 };
    expect(clipStart([{ x: 600, y: 300 }, { x: 2000, y: 300 }, { x: 2000, y: 5000 }], box)).toEqual([
      { x: 1200, y: 300 },
      { x: 2000, y: 300 },
      { x: 2000, y: 5000 },
    ]);
  });

  it('groups overlapping trace segments into shared run bundles', () => {
    const b = traceBundles([
      { key: 'p', points: [{ x: 0, y: 0 }, { x: 0, y: 1000 }, { x: 500, y: 1000 }] },
      { key: 'q', points: [{ x: 0, y: 400 }, { x: 0, y: 1000 }] },
      { key: 'r', points: [{ x: 0, y: 600 }, { x: 0, y: 2000 }] },
    ]);
    expect(b.map((x) => [x.a.y, x.b.y, x.keys.join('')])).toEqual([
      [400, 600, 'pq'],
      [600, 1000, 'pqr'],
    ]);
  });
});
