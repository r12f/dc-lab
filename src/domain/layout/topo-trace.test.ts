import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { compatibleCableAssemblies, isCompatibleCableRun } from '../design/cabling';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { assignTiles } from './assign';
import { planCrossCables } from './cross-cables';
import { newLayout } from './factory';
import { addRowAfter } from './insert';
import type { DesignLookup } from './tiles';
import {
  bypassPassThrough,
  cableConnectorPairs,
  defaultCollapsed,
  layoutTraceHeader,
  moveBlocks,
  reconcileLayoutTraces,
  reconcileTrace,
  traceDisplayName,
  traceDrawing,
  tracePortKey,
  traceTopology,
  type TopoTrace,
} from './topo-trace';
import type { CrossRackEnd, DcLayout } from './types';

describe('topo-trace partial trunks and collapsed counts', () => {
  it('pairs legacy unbalanced straight trunks 1:1 instead of an all-to-all mesh', () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const housing = device({
      id: 'fh-mpo8',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 4,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
        }),
      ],
    });
    const lib = library({ devices: [housing], racks: [frame] });
    const design = rackDesign({
      id: 'pp-rack',
      name: 'Housing Rack',
      templateId: frame.id,
      placements: [newPlacement('pp1', housing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [1, 2, 3].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
    });
    const lookup: DesignLookup = (id) => (id === design.id ? design : undefined);
    const ppEnd = (assignmentId: string, idx: number): CrossRackEnd => ({
      assignmentId,
      placementId: 'pp1',
      portRef: `rc1/${idx}`,
      connector: 1,
    });
    const legacyUnbalanced: DcLayout = {
      ...newLayout('dc-legacy', 'Legacy'),
      assignments: [
        { id: 'rA', rowId: 'r', startTile: 0, designId: design.id, label: 'R1' },
        { id: 'rB', rowId: 'r', startTile: 1, designId: design.id, label: 'R2' },
      ],
      crossCables: [
        {
          id: 'xc-legacy',
          mediaId: 'mpo8-160f-trunk-smf',
          from: [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
          to: [ppEnd('rB', 1), ppEnd('rB', 2)],
        },
      ],
    };

    expect(traceTopology(lib, lookup, legacyUnbalanced, { assignmentId: 'rA' }).links).toHaveLength(2);
    expect(cableConnectorPairs(lib.cableMedia.get('mpo8-160f-trunk-smf'), 3, 2, 'a')).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('keeps cable, port, device counts, and legend colors invariant across folded design groups, breakouts, and block moves', () => {
    const breakout4x100: CableMedia = {
      ...newCable('vendora-400g-4x100g-aec'),
      name: 'VendorA 400G to 4x100G AEC',
      type: 'aec',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: { a: { count: 1, connector: 'QSFP-DD' }, b: { count: 4, connector: 'QSFP28' } },
    };
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const sw400 = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 4, breakoutModes: ['4x100G'] })],
    });
    const node100 = device({
      id: 'node-100',
      category: 'server',
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [sw400, node100], racks: [frame], cableMedia: [breakout4x100] });

    let spineRack = rackDesign({
      id: 'spine-design',
      name: 'Spine Rack',
      templateId: frame.id,
      abbr: 'SPN',
      placements: [newPlacement('sw1', sw400.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    spineRack = {
      ...spineRack,
      crossRack: toggleCrossRack(
        spineRack,
        [
          { placementId: 'sw1', portRef: 'qsfpdd/1' },
          { placementId: 'sw1', portRef: 'qsfpdd/2' },
        ],
        lib,
      ).crossRack,
    };

    let computeRack = rackDesign({
      id: 'compute-design',
      name: 'GPU Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [
        {
          ...newPlacement('tor1', sw400.id, 'TOR1', { kind: 'rack', position: 40, face: 'front' }),
          portSettings: {
            'qsfpdd/2': { mode: '4x100G', reach: 'AEC' },
            'qsfpdd/3': { mode: '4x100G', reach: 'AEC' },
          },
        },
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`n${i + 1}`, node100.id, `N${i + 1}`, { kind: 'rack', position: (i + 1) * 2, face: 'front' }),
        ),
      ],
    });
    computeRack = {
      ...computeRack,
      crossRack: toggleCrossRack(computeRack, [{ placementId: 'tor1', portRef: 'qsfpdd/1' }], lib).crossRack,
      cables: [
        {
          id: 'brk-1',
          mediaId: breakout4x100.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'tor1', portRef: 'qsfpdd/2', connector: 1 }],
          to: [1, 2, 3, 4].map((i) => ({ placementId: `n${i}`, portRef: 'nic/1' })),
        },
        {
          id: 'brk-2',
          mediaId: breakout4x100.id,
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'tor1', portRef: 'qsfpdd/3', connector: 1 }],
          to: [5, 6, 7, 8].map((i) => ({ placementId: `n${i}`, portRef: 'nic/1' })),
        },
      ],
    };

    const designs: DesignLookup = (id) => (id === spineRack.id ? spineRack : id === computeRack.id ? computeRack : undefined);
    const r1 = addRowAfter(newLayout('hall', 'Hall'));
    let layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], spineRack.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: r1.id, tile: 1 },
        { rowId: r1.id, tile: 2 },
      ],
      computeRack.id,
    ).layout;
    const [sp, c1, c2] = layout.assignments;
    const x1 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: sp!.id, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: c1!.id, placementId: 'tor1', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    const x2 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: sp!.id, placementId: 'sw1', portRef: 'qsfpdd/2' }],
      [{ assignmentId: c2!.id, placementId: 'tor1', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    layout = {
      ...layout,
      crossCables: [
        ...x1.cables.map((c, idx) => ({ id: `xc-1-${idx + 1}`, ...c })),
        ...x2.cables.map((c, idx) => ({ id: `xc-2-${idx + 1}`, ...c })),
      ],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: sp!.id });
    expect(traced.links).toHaveLength(18);
    const trace: TopoTrace = {
      id: 't-grp',
      name: 'Row1-01 → all',
      layoutId: layout.id,
      a: { assignmentId: sp!.id },
      ...traced,
    };

    const init = defaultCollapsed(lib, designs, layout, trace);
    expect(init.has(`design:${computeRack.id}@1`)).toBe(true);

    for (const collapsed of [init, new Set([`${c1!.id}@2`, `${c2!.id}@2`]), new Set<string>()]) {
      const d = traceDrawing(lib, designs, layout, trace, collapsed);
      expect(d).toMatchObject({
        totalDevices: 19,
        totalCables: 6,
        totalPorts: 18,
        mediaIds: ['dac-400g-qsfpdd', breakout4x100.id],
      });
    }

    const moved = moveBlocks(traceDrawing(lib, designs, layout, trace, new Set()), { [`${sp!.id}@0`]: { dx: 120, dy: 60 } });
    expect(moved).toMatchObject({
      totalDevices: 19,
      totalCables: 6,
      totalPorts: 18,
      mediaIds: ['dac-400g-qsfpdd', breakout4x100.id],
    });
  });

  it('wraps 6 long cable-type legend entries onto multiple rows and expands titleHeight', () => {
    const customMedia: CableMedia[] = Array.from({ length: 6 }, (_, i) => ({
      ...newCable(`vendora-custom-cable-${i + 1}`),
      name: `VendorA 100G QSFP28 Optical Assembly Type ${i + 1}`,
      type: 'aoc',
      speedGbps: 100,
      ends: { a: { count: 1, connector: 'QSFP28' }, b: { count: 1, connector: 'QSFP28' } },
    }));
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw = device({
      id: 'sw-100',
      category: 'switch',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [sw], racks: [frame], cableMedia: customMedia });
    const design = rackDesign({
      id: 'multi-media-rack',
      name: 'Multi Media Rack',
      templateId: frame.id,
      placements: Array.from({ length: 7 }, (_, i) =>
        newPlacement(`sw${i + 1}`, sw.id, `SW${i + 1}`, { kind: 'rack', position: (i + 1) * 2, face: 'front' }),
      ),
      cables: customMedia.map((m, idx) => ({
        id: `cm-${idx + 1}`,
        mediaId: m.id,
        route: 'left' as const,
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: `qsfp28/${idx + 1}` }],
        to: [{ placementId: `sw${idx + 2}`, portRef: 'qsfp28/1' }],
      })),
    });
    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('l-mm', 'Hall MM'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;
    const res = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    const trace: TopoTrace = { id: 't-mm', name: 'Row1-01 → all', layoutId: layout.id, a: { assignmentId: rack.id }, ...res };

    const d = traceDrawing(lib, designs, layout, trace, new Set());
    const header = layoutTraceHeader(lib, d, traceDisplayName(lib, designs, layout, trace));
    expect(header.legend).toHaveLength(6);
    const distinctRows = new Set(header.legend.map((it) => it.y));
    expect(distinctRows.size).toBeGreaterThanOrEqual(2);
    expect(header.titleHeight).toBe(50 + (distinctRows.size - 1) * 18);
  });
});

describe('topo-trace with Port: any in-rack cable runs', () => {
  it('traces single-rack, whole-rack, and pinned-port topologies across Port: any runs', () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const srv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 40, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [srv, sw], racks: [frame] });

    const crossPorts = [33, 34, 35, 36];
    let computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [
        newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 9, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-srv-sw-4',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
      ],
    });
    computeRack = {
      ...computeRack,
      crossRack: toggleCrossRack(
        computeRack,
        crossPorts.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
        lib,
      ).crossRack,
    };
    expect(designIssues(lib, computeRack).count).toBe(0);
    expect(isCompatibleCableRun(lib, computeRack, computeRack.cables[0]!)).toBe(true);

    const designs: DesignLookup = (id) => (id === computeRack.id ? computeRack : undefined);
    const rowRes = addRowAfter(newLayout('hall-1', 'Hall 1'));
    const singleRackLayout = assignTiles(
      lib,
      designs,
      rowRes.layout,
      [
        { rowId: rowRes.id, tile: 0 },
        { rowId: rowRes.id, tile: 1 },
      ],
      computeRack.id,
    ).layout;
    const [r1, r2] = singleRackLayout.assignments;

    const soloRes = traceTopology(lib, designs, singleRackLayout, { assignmentId: r1!.id });
    expect(soloRes.links).toHaveLength(4);
    expect(soloRes.links.every((l) => l.kind === 'cable' && l.mediaId === 'dac-800g')).toBe(true);

    const plannedCross = planCrossCables(
      lib,
      designs,
      singleRackLayout,
      crossPorts.map((i) => ({ assignmentId: r1!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossPorts.map((i) => ({ assignmentId: r2!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aoc-800g',
    );
    expect(plannedCross.error).toBeUndefined();
    const cabledLayout: DcLayout = {
      ...singleRackLayout,
      crossCables: plannedCross.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    const wholeRes = traceTopology(lib, designs, cabledLayout, { assignmentId: r1!.id });
    expect(wholeRes.links).toHaveLength(12);
    expect(wholeRes.links.filter((l) => l.kind === 'cable')).toHaveLength(8);
    expect(wholeRes.links.filter((l) => l.kind === 'cross')).toHaveLength(4);

    const wholeDrawing = traceDrawing(
      lib,
      designs,
      cabledLayout,
      { id: 'trace-whole', name: 'C01-Row1-01 → all', layoutId: cabledLayout.id, a: { assignmentId: r1!.id }, ...wholeRes },
      new Set(),
    );
    expect(wholeDrawing.nodes.map((n) => `${n.rack}:${n.label}@${n.column}`).sort()).toEqual([
      'C01-Row1-01:SRV1@0',
      'C01-Row1-01:SW1@0',
      'C01-Row1-02:SRV1@2',
      'C01-Row1-02:SW1@1',
    ]);

    const singlePortRes = traceTopology(
      lib,
      designs,
      cabledLayout,
      { assignmentId: r1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: r2!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(singlePortRes.links).toHaveLength(6);
  });

  it('reserves cross-rack and bound ports before allocating Port: any runs and reconciles live edits', () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const srv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [srv, sw], racks: [frame] });

    const crossFirst4 = [1, 2, 3, 4];
    let rack = rackDesign({
      id: 'mix-rack',
      name: 'Mixed Compute Rack',
      templateId: frame.id,
      abbr: 'MIX',
      placements: [
        newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('srv2', srv.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 25, face: 'front' }),
      ],
    });
    rack = {
      ...rack,
      crossRack: toggleCrossRack(
        rack,
        crossFirst4.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-any-srv1',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
        {
          id: 'c-bound-srv2',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv2', portRef: 'be/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/5' }],
          route: 'left',
          quantity: 1,
        },
        {
          id: 'c-any-srv2',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv2', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'right',
          quantity: 3,
        },
      ],
    };

    expect(designIssues(lib, rack).count).toBe(0);
    const assemblies = compatibleCableAssemblies(lib, rack);
    expect(assemblies).toHaveLength(8);
    const swPorts = assemblies
      .flatMap((a) => [...a.from, ...a.to])
      .filter((e) => e.placementId === 'sw1')
      .map((e) => e.portRef);
    expect(swPorts.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))).toEqual([
      'osfp/5',
      'osfp/6',
      'osfp/7',
      'osfp/8',
      'osfp/9',
      'osfp/10',
      'osfp/11',
      'osfp/12',
    ]);

    const rowRes = addRowAfter(newLayout('hall-mix', 'Hall Mix'));
    let layout = assignTiles(
      lib,
      (id) => (id === rack.id ? rack : undefined),
      rowRes.layout,
      [
        { rowId: rowRes.id, tile: 0 },
        { rowId: rowRes.id, tile: 1 },
      ],
      rack.id,
    ).layout;
    const [a1, a2] = layout.assignments;
    const crossPlan = planCrossCables(
      lib,
      (id) => (id === rack.id ? rack : undefined),
      layout,
      crossFirst4.map((i) => ({ assignmentId: a1!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossFirst4.map((i) => ({ assignmentId: a2!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aoc-800g',
    );
    layout = { ...layout, crossCables: crossPlan.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })) };

    const lookup1: DesignLookup = (id) => (id === rack.id ? rack : undefined);
    const traced = traceTopology(lib, lookup1, layout, { assignmentId: a1!.id });
    expect(traced.links).toHaveLength(20);
    const savedTrace: TopoTrace = { id: 't-mix', name: 'Row1-01 → all', layoutId: layout.id, a: { assignmentId: a1!.id }, ...traced };
    expect(traceDrawing(lib, lookup1, layout, savedTrace, new Set()).nodes.find((n) => n.key === `${a1!.id}#sw1`)?.ports).toBe(12);

    const rackNoCross: RackDesign = { ...rack, crossRack: undefined };
    const lookupNoCross: DesignLookup = (id) => (id === rackNoCross.id ? rackNoCross : undefined);
    expect(reconcileTrace(lib, lookupNoCross, layout, savedTrace)?.links).toHaveLength(8);
    const directDrawingNoCross = traceDrawing(lib, lookupNoCross, layout, savedTrace, new Set());
    expect(directDrawingNoCross.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV2', 'SW1']);
    expect(directDrawingNoCross.edges.reduce((sum, e) => sum + e.cables, 0)).toBe(8);

    const rackShrunk: RackDesign = {
      ...rackNoCross,
      cables: rackNoCross.cables.map((c) => (c.id === 'c-any-srv1' ? { ...c, quantity: 2 } : c)),
    };
    const lookupShrunk: DesignLookup = (id) => (id === rackShrunk.id ? rackShrunk : undefined);
    expect(reconcileLayoutTraces(lib, lookupShrunk, layout, [savedTrace])[0]?.links).toHaveLength(6);
    expect(traceDrawing(lib, lookupShrunk, layout, savedTrace, new Set()).edges.reduce((s, e) => s + e.cables, 0)).toBe(6);

    const rackIncompatible: RackDesign = {
      ...rackNoCross,
      placements: rackNoCross.placements.map((p) => (p.id === 'sw1' ? { ...p, groupSettings: { osfp: { reach: 'DR8' } } } : p)),
    };
    const lookupIncompatible: DesignLookup = (id) => (id === rackIncompatible.id ? rackIncompatible : undefined);
    expect(traceTopology(lib, lookupIncompatible, layout, { assignmentId: a1!.id }).links).toEqual([]);
    expect(reconcileTrace(lib, lookupIncompatible, layout, savedTrace)).toBeUndefined();
    expect(traceDrawing(lib, lookupIncompatible, layout, savedTrace, new Set()).edges).toEqual([]);
  });

  it('supports pass-through housings, forward and reversed 1->4 breakouts, dual-leg 2xDR4 optics, repeatable stacks, and power cords on Port: any runs', () => {
    const breakoutAec4x100: CableMedia = {
      ...newCable('vendora-400g-4x100g-aec'),
      name: 'VendorA 400G 4x100G AEC',
      type: 'aec',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: { a: { count: 1, connector: 'QSFP-DD' }, b: { count: 4, connector: 'QSFP28' } },
    };
    const frame = rackFrame({
      id: 'net-48ru',
      units: 48,
      sideElements: [
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 60,
          depthMm: 100,
          weightKg: 0,
          faces: 'rear',
          inside: true,
          accepts: ['pdu'],
          slots: [{ position: 1, units: 48 }],
        },
      ],
    });
    const gpuSrv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      psus: { count: 2, inlet: 'C20', ratedW: 2000 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 16,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
    });
    const sw400 = device({
      id: 'sw-400',
      category: 'switch',
      ports: [
        portGroup({
          id: 'qsfpdd',
          formFactor: 'QSFP-DD',
          count: 16,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['4x100G'],
        }),
      ],
    });
    const housingMpo = device({
      id: 'fh-mpo8',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 16,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
        }),
      ],
    });
    const housingMpo12 = device({
      id: 'fh-mpo12',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-12',
          count: 8,
          speedGbps: 0,
          lanes: 12,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
        }),
      ],
    });
    const repeatableTray = device({
      id: 'rep-tray',
      category: 'server',
      repeatable: true,
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const qsfp28Tray = device({
      id: 'qsfp28-tray',
      category: 'server',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 32, speedGbps: 100, lanes: 4, rows: 2 })],
    });
    const verticalPdu = device({
      id: 'pdu-vert',
      category: 'pdu',
      height: { units: 0, system: 'RU' },
      ports: [portGroup({ id: 'c19', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
    });

    const lib = library({
      devices: [gpuSrv, sw800, sw400, housingMpo, housingMpo12, repeatableTray, qsfp28Tray, verticalPdu],
      racks: [frame],
      cableMedia: [breakoutAec4x100],
    });

    const trunkPorts = Array.from({ length: 8 }, (_, i) => `rc1/${i + 1}`);
    const gpuStructured = rackDesign({
      id: 'gpu-sc',
      name: 'GPU Structured Rack',
      templateId: frame.id,
      abbr: 'GSC',
      placements: [
        { ...newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        { ...newPlacement('srv2', gpuSrv.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        newPlacement('pp1', housingMpo.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      ],
      crossRack: trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 })),
      cables: [
        { id: 'g-srv1', mediaId: 'mpo8-smf', from: [{ placementId: 'srv1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 4 },
        { id: 'g-srv2', mediaId: 'mpo8-smf', from: [{ placementId: 'srv2', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'right', quantity: 4 },
      ],
    });
    const leafStructured = rackDesign({
      id: 'leaf-sc',
      name: 'Leaf Structured Rack',
      templateId: frame.id,
      abbr: 'LSC',
      placements: [
        { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }), groupSettings: { osfp: { reach: 'DR4' } } },
        newPlacement('pp1', housingMpo.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      ],
      crossRack: trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 })),
      cables: [
        { id: 'l-sw1', mediaId: 'mpo8-smf', from: [{ placementId: 'pp1', portRef: '' }], to: [{ placementId: 'sw1', portRef: '' }], route: 'left', quantity: 8 },
      ],
    });
    const scLookup: DesignLookup = (id) => (id === gpuStructured.id ? gpuStructured : id === leafStructured.id ? leafStructured : undefined);
    const scLayout = {
      ...newLayout('l-sc-any', 'SC'),
      assignments: [
        { id: 'rk-gpu', rowId: 'r1', startTile: 0, designId: gpuStructured.id, label: 'Row1-01' },
        { id: 'rk-leaf', rowId: 'r1', startTile: 1, designId: leafStructured.id, label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'trunk-8',
          mediaId: 'mpo8-160f-trunk-smf',
          from: trunkPorts.map((portRef) => ({ assignmentId: 'rk-gpu', placementId: 'pp1', portRef, connector: 1 })),
          to: trunkPorts.map((portRef) => ({ assignmentId: 'rk-leaf', placementId: 'pp1', portRef, connector: 1 })),
        },
      ],
    };

    const srv1ToLeaf = traceTopology(
      lib,
      scLookup,
      scLayout,
      { assignmentId: 'rk-gpu', ports: [1, 2, 3, 4].map((i) => ({ placementId: 'srv1', portRef: `be/${i}`, connector: 1 })) },
      { assignmentId: 'rk-leaf', ports: Array.from({ length: 16 }, (_, i) => ({ placementId: 'sw1', portRef: `osfp/${i + 1}`, connector: 1 })) },
    );
    expect(srv1ToLeaf.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
    const bypassedSrv1 = bypassPassThrough(lib, srv1ToLeaf.links, scLookup, scLayout);
    expect(bypassedSrv1).toHaveLength(4);
    expect(bypassedSrv1.every((l) => l.kind === 'cross')).toBe(true);

    for (const reversed of [false, true]) {
      const brkDesign = rackDesign({
        id: 'brk',
        name: 'Breakout Rack',
        templateId: frame.id,
        placements: [
          newPlacement('gpu1', qsfp28Tray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
          {
            ...newPlacement('sw1', sw400.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
            portSettings: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '4x100G', reach: 'AEC' }])),
          },
        ],
        cables: [
          {
            id: 'c-brk-8',
            mediaId: breakoutAec4x100.id,
            from: [{ placementId: reversed ? 'gpu1' : 'sw1', portRef: '' }],
            to: [{ placementId: reversed ? 'sw1' : 'gpu1', portRef: '' }],
            route: 'left',
            quantity: 8,
          },
        ],
      });
      const brkLookup: DesignLookup = (id) => (id === brkDesign.id ? brkDesign : undefined);
      const brkLayout: DcLayout = {
        ...newLayout('l-brk', 'BRK'),
        assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: brkDesign.id, label: 'Row1-01' }],
      };
      const brkRes = traceTopology(lib, brkLookup, brkLayout, { assignmentId: 'r1' });
      expect(brkRes.links).toHaveLength(32);
      const brkDraw = traceDrawing(
        lib,
        brkLookup,
        brkLayout,
        { id: 't-brk', name: 'Row1-01 → all', layoutId: 'l-brk', a: { assignmentId: 'r1' }, ...brkRes },
        new Set(),
      );
      expect(brkDraw.edges).toMatchObject([{ cables: 8, count: 32 }]);
    }

    const dualLegDesign = rackDesign({
      id: 'dual-leg',
      name: 'Dual Leg Rack',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
        newPlacement('pp1', housingMpo12.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      cables: [
        { id: 'c-2xdr4-4', mediaId: 'mpo12-smf', from: [{ placementId: 'sw1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 4 },
      ],
    });
    const dualLookup: DesignLookup = (id) => (id === dualLegDesign.id ? dualLegDesign : undefined);
    const dualLayout: DcLayout = {
      ...newLayout('l-dual', 'DUAL'),
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: dualLegDesign.id, label: 'Row1-01' }],
    };
    const dualRes = traceTopology(lib, dualLookup, dualLayout, { assignmentId: 'r1' });
    expect(dualRes.links).toHaveLength(4);
    const dualEnds = new Set(dualRes.links.flatMap((l) => [l.a, l.b]));
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1', connector: 2 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }))).toBe(true);

    const makeRepeatRack = (epPlacementId: string, quantity: number): RackDesign =>
      rackDesign({
        id: 'rep',
        name: 'Repeat Rack',
        templateId: frame.id,
        placements: [
          { ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
          newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        ],
        cables: [
          { id: 'c-rep', mediaId: 'dac-800g', from: [{ placementId: epPlacementId, portRef: '' }], to: [{ placementId: 'sw1', portRef: '' }], route: 'left', quantity },
        ],
      });
    const repLayout: DcLayout = {
      ...newLayout('l-rep', 'REP'),
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: 'rep', label: 'Row1-01' }],
    };

    const singleCopyRack = makeRepeatRack('srv1@2', 4);
    const singleCopyLookup: DesignLookup = (id) => (id === singleCopyRack.id ? singleCopyRack : undefined);
    const singleCopyDraw = traceDrawing(
      lib,
      singleCopyLookup,
      repLayout,
      { id: 't1', name: 'Row1-01 → all', layoutId: 'l-rep', a: { assignmentId: 'r1' }, ...traceTopology(lib, singleCopyLookup, repLayout, { assignmentId: 'r1' }) },
      new Set(),
    );
    expect(singleCopyDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV2', 'SW1']);

    const bulkCopyRack = makeRepeatRack('srv1', 16);
    const bulkCopyLookup: DesignLookup = (id) => (id === bulkCopyRack.id ? bulkCopyRack : undefined);
    const bulkCopyDraw = traceDrawing(
      lib,
      bulkCopyLookup,
      repLayout,
      { id: 't2', name: 'Row1-01 → all', layoutId: 'l-rep', a: { assignmentId: 'r1' }, ...traceTopology(lib, bulkCopyLookup, repLayout, { assignmentId: 'r1' }) },
      new Set(),
    );
    expect(bulkCopyDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV2', 'SRV3', 'SRV4', 'SW1']);
    expect(bulkCopyDraw.edges.reduce((s, e) => s + e.cables, 0)).toBe(16);

    const pwrDesign = rackDesign({
      id: 'pwr-rack',
      name: 'Power Rack',
      templateId: frame.id,
      placements: [
        newPlacement('pdu1', verticalPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      ],
      cables: [
        { id: 'c-pwr-2', mediaId: 'power-c19-c20', from: [{ placementId: 'pdu1', portRef: '' }], to: [{ placementId: 'srv1', portRef: '' }], route: 'left', quantity: 2 },
      ],
    });
    const pwrLookup: DesignLookup = (id) => (id === pwrDesign.id ? pwrDesign : undefined);
    const pwrLayout: DcLayout = {
      ...newLayout('l-pwr', 'PWR'),
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: pwrDesign.id, label: 'Row1-01' }],
    };
    expect(traceTopology(lib, pwrLookup, pwrLayout, { assignmentId: 'r1' }).links).toEqual([]);
    const pduOutlets = Array.from({ length: 6 }, (_, i) => ({ placementId: 'pdu1', portRef: `c19/${i + 1}` }));
    expect(traceTopology(lib, pwrLookup, pwrLayout, { assignmentId: 'r1', ports: pduOutlets }).links).toHaveLength(2);
  });
});
