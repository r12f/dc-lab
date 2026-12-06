import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { loadExampleProject } from '../../test/examples';
import { planCable } from '../design/cable-assign';
import { compatibleCableAssemblies, isCompatibleCableRun } from '../design/cabling';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { parseVirtual } from '../topo/virtual';
import { assignTiles } from './assign';
import { planCrossCables } from './cross-cables';
import { newLayout } from './factory';
import { synthesizeDcLayoutFromTopo } from './from-topo';
import { addRowAfter } from './insert';
import { buildDcBom } from './metrics';
import type { DesignLookup } from './tiles';
import {
  bypassPassThrough,
  cableConnectorPairs,
  cableConnectorSpans,
  cablePairs,
  defaultCollapsed,
  layoutTraceHeader,
  layoutTraceLines,
  moveBlocks,
  portConnectorCount,
  rackPortLayout,
  reconcileLayoutTraces,
  reconcileTrace,
  topBlockOf,
  TRACE_BOX_MIN_XY,
  TRACE_GEOM,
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

interface BadgeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function assertNoOverlappingVerticalSegments(polylines: { pts: { x: number; y: number }[] }[]): void {
  const verticals: { x: number; lo: number; hi: number }[] = [];
  for (const pl of polylines) {
    for (let i = 1; i < pl.pts.length; i++) {
      const p0 = pl.pts[i - 1]!;
      const p1 = pl.pts[i]!;
      if (Math.abs(p0.x - p1.x) < 1e-6 && Math.abs(p0.y - p1.y) > 1e-6) {
        verticals.push({ x: p0.x, lo: Math.min(p0.y, p1.y), hi: Math.max(p0.y, p1.y) });
      }
    }
  }
  for (let i = 0; i < verticals.length; i++) {
    for (let j = i + 1; j < verticals.length; j++) {
      const a = verticals[i]!;
      const b = verticals[j]!;
      const yOverlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (yOverlap > 0) {
        expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(8);
      }
    }
  }
}

function assertNoOverlappingBadges(badges: { text: string; box: BadgeBox }[]): void {
  for (let i = 0; i < badges.length; i++) {
    for (let j = i + 1; j < badges.length; j++) {
      const a = badges[i]!.box;
      const b = badges[j]!.box;
      const overlapX = Math.min(a.x + a.width + 1.5, b.x + b.width + 1.5) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height + 1.5, b.y + b.height + 1.5) - Math.max(a.y, b.y);
      expect(
        overlapX <= 0 || overlapY <= 0,
        `Expected badges "${badges[i]!.text}" (${JSON.stringify(a)}) and "${badges[j]!.text}" (${JSON.stringify(b)}) not to overlap`,
      ).toBe(true);
    }
  }
}

function assertLinesNeverCrossSelfLoop(lines: ReturnType<typeof layoutTraceLines>): void {
  for (let i = 0; i < lines.length; i++) {
    const self = lines[i]!;
    if (self.e.a !== self.e.b) continue;
    const trunkX = self.pts[1]!.x;
    const yLo = Math.min(self.pts[1]!.y, self.pts[2]!.y);
    const yHi = Math.max(self.pts[1]!.y, self.pts[2]!.y);
    for (let j = 0; j < lines.length; j++) {
      if (i === j) continue;
      const other = lines[j]!;
      for (let s = 1; s < other.pts.length; s++) {
        const p0 = other.pts[s - 1]!;
        const p1 = other.pts[s]!;
        if (Math.abs(p0.y - p1.y) < 1e-6) {
          const xLo = Math.min(p0.x, p1.x);
          const xHi = Math.max(p0.x, p1.x);
          if (xLo < trunkX && trunkX < xHi) {
            expect(p0.y < yLo || p0.y > yHi).toBe(true);
          }
        }
      }
    }
  }
}

function makeBreakoutDevices() {
  const gpuSrv = device({
    id: 'gpu-srv',
    category: 'server',
    height: { units: 1 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G', '4x200G'] })],
  });
  const sw800 = device({
    id: 'sw-800',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 32,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  });
  const fhMmc = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        label: 'FT1',
        formFactor: 'MMC-16',
        count: 8,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const fhMpo8 = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 8,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const consoleRouter = device({
    id: 'console-router',
    category: 'other',
    height: { units: 2 },
    ports: [portGroup({ id: 'async', role: 'console', formFactor: '68-pin', count: 3, speedGbps: 0, lanes: 1 })],
  });
  const mgmtSw = device({
    id: 'mgmt-sw',
    category: 'switch',
    height: { units: 1 },
    ports: [
      portGroup({ id: 'copper', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'uplink', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 }),
      portGroup({ id: 'console', role: 'console', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
    ],
  });
  const netFrame = rackFrame({ id: 'net-48', units: 48 });
  return { gpuSrv, sw800, fhMmc, fhMpo8, consoleRouter, mgmtSw, netFrame };
}

function buildYBreakoutFixture(mode: 'two-planes' | 'shared-switch', reversedComputeY = false) {
  const devs = makeBreakoutDevices();
  const lib = library({
    devices: [devs.gpuSrv, devs.sw800, devs.fhMmc, devs.fhMpo8, devs.consoleRouter, devs.mgmtSw],
    racks: [devs.netFrame],
  });

  const computeRack = rackDesign({
    id: 'd-compute',
    name: 'Compute Rack',
    templateId: devs.netFrame.id,
    abbr: 'CMP',
    placements: [
      newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      {
        ...newPlacement('srv1', devs.gpuSrv.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
      },
      {
        ...newPlacement('srv2', devs.gpuSrv.id, 'SRV2', { kind: 'rack', position: 12, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
      },
    ],
    crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
    cables: [
      reversedComputeY
        ? {
            id: 'c-cmp-y',
            mediaId: 'mmc16-2xmpo8-y-smf',
            route: 'left',
            quantity: 1,
            from: [
              { placementId: 'srv1', portRef: 'be/1' },
              { placementId: 'srv2', portRef: 'be/1' },
            ],
            to: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          }
        : {
            id: 'c-cmp-y',
            mediaId: 'mmc16-2xmpo8-y-smf',
            route: 'left',
            quantity: 1,
            from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
            to: [
              { placementId: 'srv1', portRef: 'be/1' },
              { placementId: 'srv2', portRef: 'be/1' },
            ],
          },
    ],
  });

  const switchRack =
    mode === 'two-planes'
      ? rackDesign({
          id: 'd-switch',
          name: 'Switch Rack',
          templateId: devs.netFrame.id,
          abbr: 'SWR',
          placements: [
            newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
            {
              ...newPlacement('sw1', devs.sw800.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
              groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
            },
            {
              ...newPlacement('sw2', devs.sw800.id, 'SW2', { kind: 'rack', position: 32, face: 'front' }),
              groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
            },
          ],
          crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
          cables: [
            {
              id: 'c-sw-y',
              mediaId: 'mmc16-2xmpo8-y-smf',
              route: 'left',
              quantity: 1,
              from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
              to: [
                { placementId: 'sw1', portRef: 'osfp/1' },
                { placementId: 'sw2', portRef: 'osfp/1' },
              ],
            },
          ],
        })
      : rackDesign({
          id: 'd-switch',
          name: 'Switch Rack',
          templateId: devs.netFrame.id,
          abbr: 'SWR',
          placements: [
            newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
            {
              ...newPlacement('sw1', devs.sw800.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
              groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
            },
          ],
          crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
          cables: [
            {
              id: 'c-sw-y',
              mediaId: 'mmc16-2xmpo8-y-smf',
              route: 'left',
              quantity: 1,
              from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
              to: [
                { placementId: 'sw1', portRef: 'osfp/1' },
                { placementId: 'sw1', portRef: 'osfp/2' },
              ],
            },
          ],
        });

  const designs: DesignLookup = (id) =>
    id === computeRack.id ? computeRack : id === switchRack.id ? switchRack : undefined;
  const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
  let layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], computeRack.id).layout;
  layout = assignTiles(lib, designs, layout, [{ rowId: rowAdded.id!, tile: 1 }], switchRack.id).layout;
  const rCompute = layout.assignments[0]!.id;
  const rSwitch = layout.assignments[1]!.id;
  layout = {
    ...layout,
    assignments: layout.assignments.map((a, idx) => ({ ...a, label: idx === 0 ? 'R01-01' : 'R01-02' })),
    crossCables: [
      {
        id: 'xc-mmc',
        mediaId: 'mmc-smf',
        from: [{ assignmentId: rCompute, placementId: 'pp1', portRef: 'rt1/1' }],
        to: [{ assignmentId: rSwitch, placementId: 'pp1', portRef: 'rt1/1' }],
      },
    ],
  };
  return { devs, lib, designs, layout, rCompute, rSwitch };
}

describe('breakout cables on pass-through patch panels', () => {
  it('isolates per-leg fiber slices across two leaf planes without leaking into sibling servers or switches', () => {
    for (const reversed of [false, true]) {
      const { lib, designs, layout, rCompute, rSwitch } = buildYBreakoutFixture('two-planes', reversed);

      const srv1Trace = traceTopology(lib, designs, layout, {
        assignmentId: rCompute,
        ports: [{ placementId: 'srv1', portRef: 'be/1' }],
      });
      expect(srv1Trace.links).toHaveLength(5);
      expect(srv1Trace.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
      expect(srv1Trace.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);

      const tSrv1: TopoTrace = {
        id: 't-srv1',
        name: 'R01-01 · SRV1 · 1p → all',
        layoutId: layout.id,
        a: { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
        ...srv1Trace,
      };
      const fmtNode = (n: { rack: string; side?: 'a' | 'b'; label: string; column: number }) =>
        `${n.rack}:${n.side ? `${n.side.toUpperCase()} · ` : ''}${n.label}@${n.column}`;
      const fullDraw = traceDrawing(lib, designs, layout, tSrv1, new Set(), false);
      expect(fullDraw.nodes.map(fmtNode).sort()).toEqual([
        'R01-01:A · SRV1@0',
        'R01-01:PP1@0',
        'R01-02:PP1@1',
        'R01-02:SW1@1',
      ]);

      const hiddenDraw = traceDrawing(lib, designs, layout, tSrv1, new Set(), true);
      expect({
        devices: hiddenDraw.totalDevices,
        cables: hiddenDraw.totalCables,
        ports: hiddenDraw.totalPorts,
      }).toEqual({ devices: 2, cables: 1, ports: 1 });
      expect(hiddenDraw.nodes.map(fmtNode).sort()).toEqual(['R01-01:A · SRV1@0', 'R01-02:SW1@1']);
      expect(hiddenDraw.edges).toHaveLength(1);
      expect(hiddenDraw.edges[0]).toMatchObject({ cables: 1, count: 1, kinds: ['cross'] });

      const srv2Trace = traceTopology(lib, designs, layout, {
        assignmentId: rCompute,
        ports: [{ placementId: 'srv2', portRef: 'be/1' }],
      });
      expect(srv2Trace.links).toHaveLength(5);
      expect(srv2Trace.links.some((l) => l.a.includes('#srv1#') || l.b.includes('#srv1#'))).toBe(false);
      expect(srv2Trace.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(false);

      const srv1ToSrv2Disjoint = traceTopology(
        lib,
        designs,
        layout,
        { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
        { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
      );
      expect(srv1ToSrv2Disjoint.links).toEqual([]);

      const wholeRack = traceTopology(lib, designs, layout, { assignmentId: rCompute });
      const bypassedPairs = bypassPassThrough(lib, wholeRack.links, designs, layout)
        .map((l) => [l.a, l.b].sort().join(' <-> '))
        .sort();
      expect(bypassedPairs).toEqual([
        `${rCompute}#srv1#be/1 <-> ${rSwitch}#sw1#osfp/1`,
        `${rCompute}#srv2#be/1 <-> ${rSwitch}#sw2#osfp/1`,
      ]);
    }
  });

  it('traverses a shared leaf switch and back across pass-through panels and drops cleanly when the trunk is cut', () => {
    const { lib, designs, layout, rCompute } = buildYBreakoutFixture('shared-switch');

    const srv1ToSrv2 = traceTopology(
      lib,
      designs,
      layout,
      { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
    );
    expect(srv1ToSrv2.links).toHaveLength(7);
    expect(srv1ToSrv2.links.some((l) => l.a.includes('#sw1#osfp/1') || l.b.includes('#sw1#osfp/1'))).toBe(true);
    expect(srv1ToSrv2.links.some((l) => l.a.includes('#sw1#osfp/2') || l.b.includes('#sw1#osfp/2'))).toBe(true);

    const traceObj: TopoTrace = {
      id: 't-case2',
      name: 'R01-01 · SRV1 · 1p → R01-01 · SRV2 · 1p',
      layoutId: layout.id,
      a: { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      b: { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
      ...srv1ToSrv2,
    };

    const fmtNode = (n: { rack: string; side?: 'a' | 'b'; label: string; column: number }) =>
      `${n.rack}:${n.side ? `${n.side.toUpperCase()} · ` : ''}${n.label}@${n.column}`;
    const fullDraw = traceDrawing(lib, designs, layout, traceObj, new Set(), false);
    expect({
      devices: fullDraw.totalDevices,
      cables: fullDraw.totalCables,
      ports: fullDraw.totalPorts,
    }).toEqual({ devices: 5, cables: 3, ports: 5 });
    expect(fullDraw.nodes.map(fmtNode).sort()).toEqual([
      'R01-01:A · SRV1@0',
      'R01-01:B · SRV2@2',
      'R01-01:PP1@0',
      'R01-02:PP1@1',
      'R01-02:SW1@1',
    ]);

    const hiddenDraw = traceDrawing(lib, designs, layout, traceObj, new Set(), true);
    expect({
      devices: hiddenDraw.totalDevices,
      cables: hiddenDraw.totalCables,
      ports: hiddenDraw.totalPorts,
    }).toEqual({ devices: 3, cables: 2, ports: 2 });
    expect(hiddenDraw.nodes.map(fmtNode).sort()).toEqual([
      'R01-01:A · SRV1@0',
      'R01-01:B · SRV2@2',
      'R01-02:SW1@1',
    ]);

    const layoutCut: DcLayout = { ...layout, crossCables: [] };
    expect(reconcileTrace(lib, designs, layoutCut, traceObj)).toBeUndefined();
    const cutDraw = traceDrawing(lib, designs, layoutCut, traceObj, new Set(), false);
    expect(cutDraw.totalDevices).toBe(0);
    expect(cutDraw.nodes).toEqual([]);
  });

  it('preserves per-leg continuity across conversion trunks, asymmetric harnesses, shuffles, and non-fiber octal breakouts', () => {
    const { devs, lib, designs: baseDesigns, layout: baseLayout, rCompute, rSwitch } = buildYBreakoutFixture('two-planes');

    for (const c of lib.cableMedia.items()) {
      const n = c.ends.a.count;
      const m = c.ends.b.count;
      expect(cableConnectorSpans(c, n, m, 'a').map((s) => [s.fromIndex, s.toIndex])).toEqual(
        cableConnectorPairs(c, n, m, 'a'),
      );
      expect(cableConnectorSpans(c, m, n, 'b').map((s) => [s.fromIndex, s.toIndex])).toEqual(
        cableConnectorPairs(c, m, n, 'b'),
      );
    }

    const pk = (r: string, pl: string, pr: string) => tracePortKey({ assignmentId: r, placementId: pl, portRef: pr });
    const yChainLinks = [
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 's1', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y1' },
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 's2', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y1' },
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 'fh', 'rm1/1'), kind: 'pass' as const },
      { a: pk('r1', 'fh', 'rm1/1'), b: pk('r2', 'fh', 'rm1/1'), kind: 'cross' as const, mediaId: 'mmc-smf', cable: 'xc' },
      { a: pk('r2', 'fh', 'rm1/1'), b: pk('r2', 'fh', 'fm1/1'), kind: 'pass' as const },
      { a: pk('r2', 'fh', 'fm1/1'), b: pk('r2', 'sw1', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y2' },
      { a: pk('r2', 'fh', 'fm1/1'), b: pk('r2', 'sw2', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y2' },
    ];
    expect(
      bypassPassThrough(lib, yChainLinks)
        .map((l) => [l.a, l.b].map((x) => x.split('#')[1]).sort().join('-'))
        .sort(),
    ).toEqual(['s1-sw1', 's2-sw2']);

    const cmpDesign = baseDesigns('d-compute')!;
    const asymCmpDesign: RackDesign = {
      ...cmpDesign,
      cables: [
        {
          id: 'c-asym',
          mediaId: 'mmc16-to-mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [{ placementId: 'srv1', portRef: 'be/1' }],
        },
      ],
    };
    const asymLookup = (id: string) => (id === asymCmpDesign.id ? asymCmpDesign : baseDesigns(id));
    const asymSrv1 = traceTopology(lib, asymLookup, baseLayout, {
      assignmentId: rCompute,
      ports: [{ placementId: 'srv1', portRef: 'be/1' }],
    });
    expect(asymSrv1.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(true);
    expect(asymSrv1.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);

    const darkSw2 = traceTopology(lib, asymLookup, baseLayout, {
      assignmentId: rSwitch,
      ports: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    });
    expect(darkSw2.links.some((l) => l.a.includes('#srv1#') || l.b.includes('#srv1#'))).toBe(false);
    const darkSw2Trace: TopoTrace = {
      id: 't-dark',
      name: 'SW2 → all',
      layoutId: baseLayout.id,
      a: { assignmentId: rSwitch, ports: [{ placementId: 'sw2', portRef: 'osfp/1' }] },
      ...darkSw2,
    };
    const darkHiddenDraw = traceDrawing(lib, asymLookup, baseLayout, darkSw2Trace, new Set(), true);
    expect({
      devices: darkHiddenDraw.totalDevices,
      cables: darkHiddenDraw.totalCables,
      ports: darkHiddenDraw.totalPorts,
    }).toEqual({ devices: 0, cables: 0, ports: 0 });

    const mpo8M2FPatch: CableMedia = {
      ...lib.cableMedia.items().find((c) => c.id === 'mpo8-smf')!,
      id: 'mpo8-m2f-smf',
      name: 'MPO-8M to MPO-8F SMF patch',
      ends: {
        a: { count: 1, connector: 'MPO-8', gender: 'male', fibers: 8 },
        b: { count: 1, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const btLib = library({
      devices: [devs.gpuSrv, devs.sw800, devs.fhMmc, devs.fhMpo8],
      racks: [devs.netFrame],
      cableMedia: [mpo8M2FPatch],
    });
    const mpo8SwitchRack = rackDesign({
      id: 'd-sw-mpo8',
      name: 'MPO8 Switch Rack',
      templateId: devs.netFrame.id,
      abbr: 'SWM',
      placements: [
        newPlacement('pp1', devs.fhMpo8.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('sw1', devs.sw800.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
        {
          ...newPlacement('sw2', devs.sw800.id, 'SW2', { kind: 'rack', position: 32, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
      cables: [
        {
          id: 'c-sw1',
          mediaId: mpo8M2FPatch.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'rc1/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/1' }],
        },
        {
          id: 'c-sw2',
          mediaId: mpo8M2FPatch.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'rc1/2' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    });
    const breakoutTrunkLookup = (id: string) => (id === mpo8SwitchRack.id ? mpo8SwitchRack : baseDesigns(id));
    const breakoutTrunkLayout: DcLayout = {
      ...baseLayout,
      assignments: baseLayout.assignments.map((a, idx) => (idx === 1 ? { ...a, designId: mpo8SwitchRack.id } : a)),
      crossCables: [
        {
          id: 'xc-160f',
          mediaId: 'mmc16-mpo8-160f-trunk-smf',
          from: [{ assignmentId: rCompute, placementId: 'pp1', portRef: 'rt1/1' }],
          to: [
            { assignmentId: rSwitch, placementId: 'pp1', portRef: 'fc1/1' },
            { assignmentId: rSwitch, placementId: 'pp1', portRef: 'fc1/2' },
          ],
        },
      ],
    };
    const btSrv1 = traceTopology(btLib, breakoutTrunkLookup, breakoutTrunkLayout, {
      assignmentId: rCompute,
      ports: [{ placementId: 'srv1', portRef: 'be/1' }],
    });
    expect(btSrv1.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(true);
    expect(btSrv1.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);
    expect(btSrv1.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);

    const shuffleCmpRack: RackDesign = {
      ...cmpDesign,
      crossRack: [
        { placementId: 'pp1', portRef: 'rt1/1' },
        { placementId: 'pp1', portRef: 'rt1/2' },
      ],
      cables: [
        {
          id: 'c-shuf',
          mediaId: 'mmc16-2x-to-mpo8-4x-shuffle-smf',
          route: 'left',
          quantity: 1,
          from: [
            { placementId: 'pp1', portRef: 'ft1/1' },
            { placementId: 'pp1', portRef: 'ft1/2' },
          ],
          to: [
            { placementId: 'srv1', portRef: 'be/1' },
            { placementId: 'srv1', portRef: 'be/2' },
            { placementId: 'srv2', portRef: 'be/1' },
            { placementId: 'srv2', portRef: 'be/2' },
          ],
        },
      ],
    };
    const shufRes = traceTopology(
      lib,
      (id) => (id === shuffleCmpRack.id ? shuffleCmpRack : baseDesigns(id)),
      { ...baseLayout, crossCables: [] },
      { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(shufRes.links).toHaveLength(2);
    expect(shufRes.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
    expect(shufRes.links.some((l) => l.a.includes('#be/2') || l.b.includes('#be/2'))).toBe(false);

    const oobRack = rackDesign({
      id: 'd-oob',
      name: 'OOB Rack',
      templateId: devs.netFrame.id,
      abbr: 'OOB',
      placements: [
        newPlacement('cr1', devs.consoleRouter.id, 'CR1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw1', devs.mgmtSw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw2', devs.mgmtSw.id, 'SW2', { kind: 'rack', position: 22, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-octal',
          mediaId: 'async-octal-68pin-8xrj45',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'cr1', portRef: 'async/1' }],
          to: [
            { placementId: 'sw1', portRef: 'console/1' },
            { placementId: 'sw2', portRef: 'console/1' },
          ],
        },
      ],
    });
    const rowOob = addRowAfter(newLayout('lay-oob', 'OOB DC'));
    const oobLayout = assignTiles(lib, () => oobRack, rowOob.layout, [{ rowId: rowOob.id!, tile: 0 }], oobRack.id).layout;
    const oobRackId = oobLayout.assignments[0]!.id;
    const sw1ConsoleTrace = traceTopology(lib, () => oobRack, oobLayout, {
      assignmentId: oobRackId,
      ports: [{ placementId: 'sw1', portRef: 'console/1' }],
    });
    expect(sw1ConsoleTrace.links).toHaveLength(1);
    expect(sw1ConsoleTrace.links[0]?.a.includes('#sw2#') || sw1ConsoleTrace.links[0]?.b.includes('#sw2#')).toBe(false);
    expect(
      traceTopology(
        lib,
        () => oobRack,
        oobLayout,
        { assignmentId: oobRackId, ports: [{ placementId: 'sw1', portRef: 'console/1' }] },
        { assignmentId: oobRackId, ports: [{ placementId: 'sw2', portRef: 'console/1' }] },
      ).links,
    ).toEqual([]);
  });
});

describe('dragged bracket lanes and badge spacing', () => {
  it('routes cross-column cable types onto distinct vertical bracket lanes with non-overlapping count badges when stacked vertically', () => {
    const devs = makeBreakoutDevices();
    const lib = library({ devices: [devs.sw800], racks: [devs.netFrame] });

    let leafDesign = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: devs.netFrame.id,
      abbr: 'LR',
      placements: [newPlacement('sw-1', devs.sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    leafDesign = {
      ...leafDesign,
      crossRack: toggleCrossRack(
        leafDesign,
        [
          { placementId: 'sw-1', portRef: 'osfp/1' },
          { placementId: 'sw-1', portRef: 'osfp/2' },
          { placementId: 'sw-1', portRef: 'mgmt/1' },
        ],
        lib,
      ).crossRack,
    };
    const designs: DesignLookup = (id) => (id === leafDesign.id ? leafDesign : undefined);
    const row = addRowAfter(newLayout('dc-1', 'Campus DC'));
    let layout = assignTiles(
      lib,
      designs,
      row.layout,
      [
        { rowId: row.id!, tile: 0 },
        { rowId: row.id!, tile: 1 },
      ],
      leafDesign.id,
    ).layout;
    const [r1, r2] = layout.assignments;

    const osfpPlan = planCrossCables(
      lib,
      designs,
      layout,
      [
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      [
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      'dac-800g',
    );
    const mgmtPlan = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: r1!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      [{ assignmentId: r2!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      'cat6a',
    );
    layout = {
      ...layout,
      crossCables: [
        ...osfpPlan.cables.map((c, idx) => ({ id: `xc-dac-${idx + 1}`, ...c })),
        ...mgmtPlan.cables.map((c, idx) => ({ id: `xc-cat6a-${idx + 1}`, ...c })),
      ],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: r1!.id });
    const trace: TopoTrace = {
      id: 'trace-dual',
      name: `${r1!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: r1!.id },
      ...traced,
    };

    const base = traceDrawing(lib, designs, layout, trace, new Set());
    expect(base.edges).toHaveLength(2);
    expect(base.edges.every((e) => e.lane === undefined)).toBe(true);

    const rack1 = base.racks.find((r) => r.assignmentId === r1!.id)!;
    const rack2 = base.racks.find((r) => r.assignmentId === r2!.id)!;
    expect(rack1).toMatchObject({ x: 54, y: 24 });
    expect(rack2).toMatchObject({ x: 452, y: 24 });

    const moved = moveBlocks(base, {
      [rack1.key]: { dx: 104 - rack1.x, dy: 24 - rack1.y },
      [rack2.key]: { dx: 104 - rack2.x, dy: 135 - rack2.y },
    });

    expect(base.edges.every((e) => !('lane' in e))).toBe(true);
    expect(moved.edges.map((e) => e.lane)).toEqual([0, 1]);

    const lines = layoutTraceLines(moved);
    expect(lines).toHaveLength(2);
    const trunkXs = lines.map((ln) => ln.pts[1]!.x);
    expect(trunkXs).toEqual([92, 82]);
    expect(Math.abs(trunkXs[0]! - trunkXs[1]!)).toBe(TRACE_GEOM.lane);

    for (let i = 0; i < lines.length; i++) {
      const b = lines[i]!.badge;
      for (let j = 0; j < lines.length; j++) {
        if (i === j) continue;
        const otherTrunkX = lines[j]!.pts[1]!.x;
        expect(b.rectX + b.width + 0.75 < otherTrunkX - 1.1 || b.rectX - 0.75 > otherTrunkX + 1.1).toBe(true);
      }
    }
    assertNoOverlappingBadges(
      lines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );
  });

  it('keeps multi-hop staggered tier stacks free of trunk collisions, box crossings, and badge overlaps, and clamps at left wall', () => {
    const devs = makeBreakoutDevices();
    const lib = library({ devices: [devs.sw800], racks: [devs.netFrame] });
    const mkSwitchDesign = (id: string, name: string, abbr: string): RackDesign => {
      const base = rackDesign({
        id,
        name,
        templateId: devs.netFrame.id,
        abbr,
        placements: [newPlacement('sw-1', devs.sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
      });
      const marked = toggleCrossRack(
        base,
        [
          ...Array.from({ length: 24 }, (_, i) => ({ placementId: 'sw-1', portRef: `osfp/${i + 1}` })),
          { placementId: 'sw-1', portRef: 'mgmt/1' },
        ],
        lib,
      );
      return { ...base, crossRack: marked.crossRack };
    };

    const spineDesign = mkSwitchDesign('spine-rack', 'Spine Rack', 'SR');
    const leafDesign = mkSwitchDesign('leaf-rack', 'Leaf Rack', 'LR');
    const torDesign = mkSwitchDesign('tor-rack', 'ToR Rack', 'TR');
    const map: Record<string, RackDesign> = {
      [spineDesign.id]: spineDesign,
      [leafDesign.id]: leafDesign,
      [torDesign.id]: torDesign,
    };
    const designs: DesignLookup = (id) => map[id];

    const row = addRowAfter(newLayout('dc-tiers', 'Tiered DC'));
    let layout: DcLayout = row.layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 0 }], spineDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 1 }], leafDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 2 }], torDesign.id).layout;
    const [sp, lf, tr] = layout.assignments;

    const addCross = (
      fromRack: string,
      fromPorts: string[],
      toRack: string,
      toPorts: string[],
      mediaId: string,
      prefix: string,
    ) => {
      const plan = planCrossCables(
        lib,
        designs,
        layout,
        fromPorts.map((portRef) => ({ assignmentId: fromRack, placementId: 'sw-1', portRef })),
        toPorts.map((portRef) => ({ assignmentId: toRack, placementId: 'sw-1', portRef })),
        mediaId,
      );
      expect(plan.error).toBeUndefined();
      layout = {
        ...layout,
        crossCables: [
          ...(layout.crossCables ?? []),
          ...plan.cables.map((c, idx) => ({ id: `${prefix}-${idx + 1}`, ...c })),
        ],
      };
    };

    const spLfOsfp = Array.from({ length: 16 }, (_, i) => `osfp/${i + 1}`);
    addCross(sp!.id, spLfOsfp, lf!.id, spLfOsfp, 'dac-800g', 'sp-lf-dac');
    addCross(sp!.id, ['osfp/17', 'osfp/18'], lf!.id, ['osfp/17', 'osfp/18'], 'aoc-800g', 'sp-lf-aoc');
    addCross(sp!.id, ['mgmt/1'], lf!.id, ['mgmt/1'], 'cat6a', 'sp-lf-mgmt');
    addCross(
      lf!.id,
      ['osfp/19', 'osfp/20', 'osfp/21', 'osfp/22'],
      tr!.id,
      ['osfp/1', 'osfp/2', 'osfp/3', 'osfp/4'],
      'dac-800g',
      'lf-tr-dac',
    );
    addCross(lf!.id, ['osfp/23', 'osfp/24'], tr!.id, ['osfp/5', 'osfp/6'], 'aoc-800g', 'lf-tr-aoc');
    addCross(sp!.id, ['osfp/19', 'osfp/20'], tr!.id, ['osfp/7', 'osfp/8'], 'aoc-800g', 'sp-tr-aoc');

    const traced = traceTopology(lib, designs, layout, { assignmentId: sp!.id });
    const trace: TopoTrace = {
      id: 'trace-tiers',
      name: `${sp!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: sp!.id },
      ...traced,
    };

    const base = traceDrawing(lib, designs, layout, trace, new Set());
    const spRack = base.racks.find((r) => r.assignmentId === sp!.id)!;
    const lfRack = base.racks.find((r) => r.assignmentId === lf!.id)!;
    const trRack = base.racks.find((r) => r.assignmentId === tr!.id)!;

    const staggered = moveBlocks(base, {
      [spRack.key]: { dx: 150 - spRack.x, dy: 24 - spRack.y },
      [lfRack.key]: { dx: 130 - lfRack.x, dy: 135 - lfRack.y },
      [trRack.key]: { dx: 158 - trRack.x, dy: 246 - trRack.y },
    });
    const staggeredLines = layoutTraceLines(staggered);
    expect(staggeredLines).toHaveLength(6);

    const minRackLeft = Math.min(...staggered.racks.map((r) => r.x));
    expect(minRackLeft).toBe(130);
    for (const ln of staggeredLines) {
      expect(ln.pts[1]!.x).toBeLessThanOrEqual(minRackLeft - 12);
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
    assertNoOverlappingVerticalSegments(staggeredLines);
    assertNoOverlappingBadges(
      staggeredLines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );

    const atLeftStop = moveBlocks(base, {
      [spRack.key]: { dx: -900, dy: 24 - spRack.y },
      [lfRack.key]: { dx: -900, dy: 135 - lfRack.y },
      [trRack.key]: { dx: -900, dy: 246 - trRack.y },
    });
    const wallHeader = layoutTraceHeader(lib, atLeftStop, traceDisplayName(lib, designs, layout, trace));
    const wallLines = layoutTraceLines(atLeftStop);
    for (const ln of wallLines) {
      expect(ln.pts[1]!.x - 2.5).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      expect(ln.badge.rectX + ln.badge.width).toBeLessThanOrEqual(wallHeader.svgWidth);
    }
    assertNoOverlappingVerticalSegments(wallLines);
    assertNoOverlappingBadges(
      wallLines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );
  });
});

describe('same-device loopback and hairpin cables', () => {
  it('draws same-device switch loopbacks and housing hairpins, counts totals, and preserves totals when folded', () => {
    const devs = makeBreakoutDevices();
    const lib = library({ devices: [devs.mgmtSw, devs.fhMpo8], racks: [devs.netFrame] });
    const design = rackDesign({
      id: 'new-rack-design',
      name: 'New rack design',
      templateId: devs.netFrame.id,
      placements: [
        newPlacement('sw1', devs.mgmtSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', devs.mgmtSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('pp1', devs.fhMpo8.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
    });

    const c1 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/1' }], [{ placementId: 'sw1', portRef: 'copper/1' }], 'cat6a', 'left');
    const c2 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/2' }], [{ placementId: 'sw2', portRef: 'copper/3' }], 'cat6a', 'left');
    const c3 = planCable(lib, design, [{ placementId: 'pp1', portRef: 'fc1/1' }], [{ placementId: 'pp1', portRef: 'fc1/2' }], 'mpo8-smf', 'left');
    expect(c1.error).toBeUndefined();
    expect(c2.error).toBeUndefined();
    expect(c3.error).toBeUndefined();
    design.cables.push({ id: 'c1', ...c1.runs[0]! }, { id: 'c2', ...c2.runs[0]! }, { id: 'c3', ...c3.runs[0]! });

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-1', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;

    const rAll = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    expect(rAll.links).toHaveLength(3);
    const tAll: TopoTrace = {
      id: 'trace-all',
      name: traceDisplayName(lib, designs, layout, { name: '', a: { assignmentId: rack.id } }),
      layoutId: layout.id,
      a: { assignmentId: rack.id },
      ...rAll,
    };
    const dAll = traceDrawing(lib, designs, layout, tAll, new Set());
    expect(dAll).toMatchObject({
      totalDevices: 3,
      totalCables: 3,
      totalPorts: 3,
      mediaIds: ['cat6a', 'mpo8-smf'],
    });
    expect(dAll.edges.map((e) => ({ a: e.a, b: e.b, mediaId: e.mediaId, cables: e.cables, count: e.count }))).toEqual([
      { a: `${rack.id}#pp1`, b: `${rack.id}#pp1`, mediaId: 'mpo8-smf', cables: 1, count: 1 },
      { a: `${rack.id}#sw1`, b: `${rack.id}#sw2`, mediaId: 'cat6a', cables: 1, count: 1 },
      { a: `${rack.id}#sw2`, b: `${rack.id}#sw2`, mediaId: 'cat6a', cables: 1, count: 1 },
    ]);

    const linesAll = layoutTraceLines(dAll);
    expect(linesAll).toHaveLength(3);
    for (const ln of linesAll) {
      expect(Math.abs(ln.pts[2]!.y - ln.pts[1]!.y)).toBeGreaterThanOrEqual(18);
      expect(ln.pts[1]!.x).toBeLessThan(ln.pts[0]!.x - 20);
      expect(ln.badge.rectX).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
    assertNoOverlappingVerticalSegments(linesAll);
    assertLinesNeverCrossSelfLoop(linesAll);
    assertNoOverlappingBadges(
      linesAll.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );

    const headerAll = layoutTraceHeader(lib, dAll, tAll.name);
    expect(headerAll.summaryText).toBe('C01-Row1-01 → all · 3 devices · 3 cables · 3 ports');
    expect(headerAll.legend.map((x) => x.fullLabel)).toEqual([
      'Cat6A patch',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);

    const dAllShut = traceDrawing(lib, designs, layout, tAll, new Set([`${rack.id}@0`]));
    expect(dAllShut.edges).toEqual([]);
    expect(dAllShut).toMatchObject({
      totalDevices: 3,
      totalCables: 3,
      totalPorts: 3,
      mediaIds: ['cat6a', 'mpo8-smf'],
    });
  });

  it('routes parallel self-loops alongside peer links, preserves via self-loops when hiding pass-through, and sums asymmetric breakout loopbacks', () => {
    const devs = makeBreakoutDevices();
    const sw400 = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const fhDualMmc = device({
      id: 'fh-dual-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 4,
          speedGbps: 0,
          lanes: 32,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
      ],
    });
    const torBreakout = device({
      id: 'tor-brk',
      category: 'switch',
      ports: [
        portGroup({ id: 'sfp28', formFactor: 'SFP28', count: 12, speedGbps: 25, lanes: 1 }),
        portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4, breakoutModes: ['4x25G'] }),
      ],
    });
    const breakout4x25: CableMedia = {
      ...newCable('generic-100g-4x25g-dac'),
      name: '100G QSFP28 to 4x25G SFP28 DAC',
      type: 'copper-dac',
      speedGbps: 100,
      ends: {
        a: { count: 1, connector: 'QSFP28' },
        b: { count: 4, connector: 'SFP28' },
      },
    };
    const lib = library({
      devices: [devs.mgmtSw, sw400, fhDualMmc, torBreakout],
      racks: [devs.netFrame],
      cableMedia: [breakout4x25],
    });

    let peerDesign = rackDesign({
      id: 'peer-rack',
      name: 'Peer Rack',
      templateId: devs.netFrame.id,
      placements: [newPlacement('sp1', devs.mgmtSw.id, 'SP1', { kind: 'rack', position: 20, face: 'front' })],
    });
    peerDesign = {
      ...peerDesign,
      crossRack: toggleCrossRack(peerDesign, [{ placementId: 'sp1', portRef: 'uplink/1' }], lib).crossRack,
    };

    let mainDesign = rackDesign({
      id: 'main-rack',
      name: 'Main Rack',
      templateId: devs.netFrame.id,
      placements: [
        newPlacement('sw1', devs.mgmtSw.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
        newPlacement('sw2', devs.mgmtSw.id, 'SW2', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw3', devs.mgmtSw.id, 'SW3', { kind: 'rack', position: 10, face: 'front' }),
      ],
    });
    mainDesign = {
      ...mainDesign,
      crossRack: toggleCrossRack(mainDesign, [{ placementId: 'sw2', portRef: 'uplink/1' }], lib).crossRack,
      cables: [
        { id: 'up-peer', mediaId: 'cat6a', route: 'left', quantity: 1, from: [{ placementId: 'sw1', portRef: 'copper/1' }], to: [{ placementId: 'sw2', portRef: 'copper/1' }] },
        { id: 'down-peer', mediaId: 'cat6a', route: 'left', quantity: 1, from: [{ placementId: 'sw2', portRef: 'copper/2' }], to: [{ placementId: 'sw3', portRef: 'copper/1' }] },
        { id: 'self-cat6a', mediaId: 'cat6a', route: 'left', quantity: 1, from: [{ placementId: 'sw2', portRef: 'copper/3' }], to: [{ placementId: 'sw2', portRef: 'copper/4' }] },
        { id: 'self-dac', mediaId: 'dac-100g', route: 'left', quantity: 1, from: [{ placementId: 'sw2', portRef: 'uplink/2' }], to: [{ placementId: 'sw2', portRef: 'uplink/3' }] },
      ],
    };

    const designs: DesignLookup = (id) => (id === peerDesign.id ? peerDesign : id === mainDesign.id ? mainDesign : undefined);
    const row = addRowAfter(newLayout('dc-multi', 'Multi DC'));
    let layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], peerDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 1 }], mainDesign.id).layout;
    const [rPeer, rMain] = layout.assignments;
    const xc = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: rPeer!.id, placementId: 'sp1', portRef: 'uplink/1' }],
      [{ assignmentId: rMain!.id, placementId: 'sw2', portRef: 'uplink/1' }],
      'aoc-100g',
    );
    expect(xc.error).toBeUndefined();
    layout = { ...layout, crossCables: [{ id: 'xc-1', ...xc.cables[0]! }] };

    const res = traceTopology(lib, designs, layout, { assignmentId: rPeer!.id });
    expect(res.links).toHaveLength(5);
    const trace: TopoTrace = { id: 't-multi', name: 'Peer -> all', layoutId: layout.id, a: { assignmentId: rPeer!.id }, ...res };
    const drawing = traceDrawing(lib, designs, layout, trace, new Set());
    expect(drawing).toMatchObject({ totalDevices: 4, totalCables: 5, totalPorts: 5 });
    expect(drawing.edges).toHaveLength(5);

    const lines = layoutTraceLines(drawing);
    expect(lines).toHaveLength(5);
    assertNoOverlappingVerticalSegments(lines);
    assertLinesNeverCrossSelfLoop(lines);
    assertNoOverlappingBadges(
      lines.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );

    const clamped = moveBlocks(drawing, { [`${rMain!.id}@1`]: { dx: -600, dy: 0 } });
    const clampedLines = layoutTraceLines(clamped);
    assertNoOverlappingVerticalSegments(clampedLines);
    assertNoOverlappingBadges(
      clampedLines.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );
    for (const ln of clampedLines) {
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }

    const viaLoopRack = rackDesign({
      id: 'via-loop',
      name: 'Via Loop Rack',
      templateId: devs.netFrame.id,
      placements: [
        {
          ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: { 'qsfpdd/1': { reach: 'DR4' }, 'qsfpdd/2': { reach: 'DR4' } },
        },
        newPlacement('fh1', fhDualMmc.id, 'FH1', { kind: 'rack', position: 38, face: 'front' }),
        newPlacement('fh2', fhDualMmc.id, 'FH2', { kind: 'rack', position: 40, face: 'front' }),
      ],
      cables: [
        { id: 'vl-1', mediaId: 'mmc16-to-mpo8-smf', route: 'left', quantity: 1, from: [{ placementId: 'fh1', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }] },
        { id: 'vl-trunk', mediaId: 'mmc-smf', route: 'left', quantity: 1, from: [{ placementId: 'fh1', portRef: 'rm1/1', connector: 1 }], to: [{ placementId: 'fh2', portRef: 'rm1/1', connector: 1 }] },
        { id: 'vl-2', mediaId: 'mmc16-to-mpo8-smf', route: 'left', quantity: 1, from: [{ placementId: 'fh2', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/2', connector: 1 }] },
      ],
    });
    const viaLookup: DesignLookup = (id) => (id === viaLoopRack.id ? viaLoopRack : undefined);
    const viaLayout = assignTiles(lib, viaLookup, row.layout, [{ rowId: row.id!, tile: 0 }], viaLoopRack.id).layout;
    const viaRackId = viaLayout.assignments[0]!.id;
    const viaRes = traceTopology(lib, viaLookup, viaLayout, { assignmentId: viaRackId });
    const viaHidden = traceDrawing(
      lib,
      viaLookup,
      viaLayout,
      { id: 't-via-loop', name: 'Via Loop', layoutId: viaLayout.id, a: { assignmentId: viaRackId }, ...viaRes },
      new Set(),
      true,
    );
    expect(viaHidden).toMatchObject({ totalDevices: 1, totalCables: 1, totalPorts: 1 });
    expect(viaHidden.edges).toHaveLength(1);
    expect(viaHidden.edges[0]!.a).toBe(`${viaRackId}#sw`);
    expect(viaHidden.edges[0]!.b).toBe(`${viaRackId}#sw`);
    expect(viaHidden.edges[0]!.mediaId).toMatch(/^via:/);

    const brkRack = rackDesign({
      id: 'brk-loop',
      name: 'Breakout Loop Rack',
      templateId: devs.netFrame.id,
      placements: [
        {
          ...newPlacement('tor', torBreakout.id, 'TOR1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: { 'qsfp28/1': { mode: '4x25G' }, 'qsfp28/2': { mode: '4x25G' } },
        },
      ],
      cables: [
        { id: 'brk-fwd', mediaId: breakout4x25.id, route: 'left', quantity: 1, from: [{ placementId: 'tor', portRef: 'qsfp28/1' }], to: [1, 2, 3, 4].map((i) => ({ placementId: 'tor', portRef: `sfp28/${i}` })) },
        { id: 'brk-rev', mediaId: breakout4x25.id, route: 'left', quantity: 1, from: [5, 6, 7, 8].map((i) => ({ placementId: 'tor', portRef: `sfp28/${i}` })), to: [{ placementId: 'tor', portRef: 'qsfp28/2' }] },
      ],
    });
    const brkLookup: DesignLookup = (id) => (id === brkRack.id ? brkRack : undefined);
    const brkLayout = assignTiles(lib, brkLookup, row.layout, [{ rowId: row.id!, tile: 0 }], brkRack.id).layout;
    const brkRackId = brkLayout.assignments[0]!.id;
    const brkRes = traceTopology(lib, brkLookup, brkLayout, { assignmentId: brkRackId });
    expect(brkRes.links).toHaveLength(8);
    const brkDrawing = traceDrawing(
      lib,
      brkLookup,
      brkLayout,
      { id: 't-brk', name: 'Breakout', layoutId: brkLayout.id, a: { assignmentId: brkRackId }, ...brkRes },
      new Set(),
    );
    expect(brkDrawing).toMatchObject({ totalDevices: 1, totalCables: 2, totalPorts: 8 });
    expect(brkDrawing.edges[0]).toMatchObject({ cables: 2, count: 8 });
  });
});

describe('multi-thousand-rack tracing scale', () => {
  it('traces, reconciles, expands/collapses, and moves blocks on the 20,992-rack example hall without quadratic scans', async () => {
    const railProj = await loadExampleProject();
    const lib = library(railProj);
    const designMap = new Map(railProj.rackDesigns.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => designMap.get(id);
    const topo = railProj.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const synth = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: railProj.rackDesigns,
      lib,
      layoutId: topo.id,
      layoutName: virtual.name || topo.id,
    });
    const fullLayout = synth.layout;
    expect(fullLayout.assignments).toHaveLength(20_992);

    const computeRack = fullLayout.assignments.find((a) => a.designId === 'nvl72-800g-compute-rack')!;
    expect(computeRack).toBeDefined();

    const tTrace0 = performance.now();
    const traced = traceTopology(lib, designs, fullLayout, { assignmentId: computeRack.id });
    expect(traced.links).toHaveLength(90);
    expect(performance.now() - tTrace0).toBeLessThan(500);

    const sessionTrace: TopoTrace = {
      id: 'trace-512su',
      name: `${computeRack.label} → all`,
      layoutId: fullLayout.id,
      a: { assignmentId: computeRack.id },
      ...traced,
    };

    const tOps0 = performance.now();
    const reconciled = reconcileLayoutTraces(lib, designs, fullLayout, [sessionTrace]);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toBe(sessionTrace);

    const initCollapsed = defaultCollapsed(lib, designs, fullLayout, sessionTrace, false);
    expect(initCollapsed.has(`${computeRack.id}@0`)).toBe(true);

    const collapsedDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, initCollapsed, false);
    expect(collapsedDrawing.nodes).toHaveLength(1);
    expect(collapsedDrawing.nodes[0]).toMatchObject({ key: `sum:${computeRack.id}@0`, devices: 33, side: 'a' });

    const expandedDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, new Set(), false);
    expect(expandedDrawing.nodes).toHaveLength(33);
    expect(expandedDrawing.edges.length).toBeGreaterThan(0);

    const hiddenPassDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, new Set(), true);
    expect(hiddenPassDrawing.nodes).toHaveLength(33);
    expect(bypassPassThrough(lib, sessionTrace.links, designs, fullLayout)).toHaveLength(90);

    const moved = moveBlocks(expandedDrawing, { [`${computeRack.id}@0`]: { dx: 60, dy: 40 } });
    expect(moved.racks[0]?.x).toBe((expandedDrawing.racks[0]?.x ?? 0) + 60);
    expect(performance.now() - tOps0).toBeLessThan(500);

    const secondCompute = fullLayout.assignments.find(
      (a) => a.designId === 'nvl72-800g-compute-rack' && a.id !== computeRack.id,
    )!;
    const tDisconn0 = performance.now();
    const disconnected = traceTopology(
      lib,
      designs,
      fullLayout,
      { assignmentId: computeRack.id },
      { assignmentId: secondCompute.id },
    );
    expect(disconnected.links).toEqual([]);
    expect(performance.now() - tDisconn0).toBeLessThan(250);

    const t0Racks = fullLayout.assignments.filter(
      (a) => a.designId !== 'nvl72-800g-compute-rack' && a.designId !== 'cdu-sidecar-110kw',
    );
    expect(t0Racks.length).toBeGreaterThanOrEqual(2);
    const t0Design = designs(t0Racks[0]!.designId)!;
    const swPlacement = t0Design.placements.find((p) => lib.devices.get(p.deviceId)?.category === 'switch')!;
    const marked = toggleCrossRack(t0Design, [{ placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }], lib);
    expect(marked.error).toBeUndefined();
    const t0WithCross: RackDesign = { ...t0Design, crossRack: marked.crossRack };
    const crossDesigns: DesignLookup = (id) => (id === t0WithCross.id ? t0WithCross : designs(id));

    const xPlan = planCrossCables(
      lib,
      crossDesigns,
      fullLayout,
      [{ assignmentId: t0Racks[0]!.id, placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }],
      [{ assignmentId: t0Racks[1]!.id, placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }],
      'mpo8-smf',
    );
    expect(xPlan.error).toBeUndefined();
    const crossHall: DcLayout = {
      ...fullLayout,
      crossCables: xPlan.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    const tCross0 = performance.now();
    const crossResult = traceTopology(lib, crossDesigns, crossHall, { assignmentId: t0Racks[0]!.id });
    expect(crossResult.links.some((l) => l.kind === 'cross')).toBe(true);
    expect(performance.now() - tCross0).toBeLessThan(500);

    const savedCrossTrace: TopoTrace = {
      id: 'trace-cross',
      name: `${t0Racks[0]!.label} → all`,
      layoutId: crossHall.id,
      a: { assignmentId: t0Racks[0]!.id },
      ...crossResult,
    };
    expect(reconcileTrace(lib, crossDesigns, crossHall, savedCrossTrace)?.links.some((l) => l.kind === 'cross')).toBe(true);

    const afterUnmark = reconcileTrace(lib, designs, crossHall, savedCrossTrace);
    expect(afterUnmark?.links.some((l) => l.kind === 'cross') ?? false).toBe(false);
    const drawingAfterUnmark = traceDrawing(lib, designs, crossHall, savedCrossTrace, new Set(), false);
    expect(drawingAfterUnmark.nodes.some((n) => n.assignmentId === t0Racks[1]!.id)).toBe(false);
  }, 15_000);

  it('traces a 4x OSFP DAC carrying stale shuffle mapping 1:1 instead of all-to-all', () => {
    const sw = device({
      id: 'sw-osfp-dac',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const staleDac = {
      schema: 'dc-lab/cable@1' as const,
      id: 'dac-stale-shuffle',
      name: '800G 4x OSFP DAC',
      type: 'copper-dac' as const,
      speedGbps: 3200,
      mapping: 'shuffle' as const,
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    };
    const design: RackDesign = {
      ...rackDesign({ id: 'd1', name: 'Switch Rack', templateId: 'network-42ru-600' }),
      placements: [
        {
          id: 'sw1',
          deviceId: sw.id,
          label: 'SW1',
          mount: { kind: 'rack', position: 10, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: 'DAC' } },
        },
        {
          id: 'sw2',
          deviceId: sw.id,
          label: 'SW2',
          mount: { kind: 'rack', position: 14, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: 'DAC' } },
        },
      ],
      cables: [
        {
          id: 'run-1',
          mediaId: staleDac.id,
          route: 'left',
          quantity: 1,
          from: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
          to: [1, 2, 3, 4].map((i) => ({ placementId: 'sw2', portRef: `osfp/${i}` })),
        },
      ],
    };
    const layout: DcLayout = {
      ...newLayout('l1', 'Hall'),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'd1', label: 'R1' }],
    };
    const lib = library({ devices: [sw], cableMedia: [staleDac], rackDesigns: [design], layouts: [layout] });
    const trace = traceTopology(lib, (id) => (id === 'd1' ? design : undefined), layout, {
      assignmentId: 'r1',
      ports: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });
    expect(trace.links).toHaveLength(4);
    const touchingPort1 = trace.links.filter((l) => l.a === 'r1#sw1#osfp/1' || l.b === 'r1#sw1#osfp/1');
    expect(touchingPort1).toHaveLength(1);
    expect(touchingPort1[0]).toMatchObject({ a: 'r1#sw1#osfp/1', b: 'r1#sw2#osfp/1' });
  });
});

describe('topo-trace core graph traversal, collapsing, pass-through bypass, and reconciliation', () => {
  const sw400 = device({
    id: 'sw-400',
    category: 'switch',
    ports: [
      portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'console', role: 'console', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
    ],
  });
  const sw800 = device({
    id: 'sw-800',
    category: 'switch',
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G'] })],
  });
  const gpuSrv = device({
    id: 'srv-8u',
    category: 'server',
    height: { units: 8 },
    ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const fhMmc = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fm1',
        label: 'FM1',
        formFactor: 'MMC-16',
        count: 4,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
      }),
    ],
  });
  const fhMpo = device({
    id: 'fh-mpo',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 24,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const frame42 = rackFrame({ id: 'net-42', units: 42 });
  const frame48 = rackFrame({ id: 'net-48', units: 48 });
  const lib = library({ devices: [sw400, sw800, gpuSrv, fhMmc, fhMpo], racks: [frame42, frame48] });

  function makeRack(id: string, withPeer: boolean): RackDesign {
    const d = rackDesign({
      id,
      name: id,
      templateId: frame42.id,
      placements: [
        { ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('fh', fhMmc.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'fh', portRef: 'rm1/1', connector: 1 },
        { placementId: 'fh', portRef: 'rm1/2', connector: 1 },
      ],
      cables: [
        { id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 },
      ],
    });
    if (withPeer) {
      d.placements.push(newPlacement('sw2', sw400.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }));
      d.cables.push({ id: 'c2', from: [{ placementId: 'sw', portRef: 'qsfpdd/2' }], to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }], route: 'left', mediaId: 'dac-400g-qsfpdd', quantity: 1 });
    } else {
      d.placements.push(newPlacement('sw4', sw400.id, 'SW4', { kind: 'rack', position: 5, face: 'front' }));
    }
    return d;
  }

  const d1 = makeRack('d1', true);
  const d3 = makeRack('d3', false);
  const designs: DesignLookup = (id) => (id === 'd1' ? d1 : id === 'd3' ? d3 : undefined);
  const layout = {
    id: 'l',
    assignments: [
      { id: 'r1', rowId: 'x', startTile: 0, designId: 'd1', label: 'R1' },
      { id: 'r3', rowId: 'x', startTile: 2, designId: 'd3', label: 'R3' },
    ],
    crossCables: [{ id: 'xc', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/1', connector: 1 }], to: [{ assignmentId: 'r3', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
  } as unknown as DcLayout;
  const SW1 = Array.from({ length: 32 }, (_, i) => ({ placementId: 'sw', portRef: `qsfpdd/${i + 1}` }));
  const key = (a: string, p: string, r: string) => tracePortKey({ assignmentId: a, placementId: p, portRef: r });

  it('pairs cable connectors 1:1, 1:n fan-out, and shuffle all-to-all', () => {
    expect(cablePairs(2, 2)).toEqual([[0, 0], [1, 1]]);
    expect(cablePairs(2, 4)).toEqual([[0, 0], [0, 1], [1, 2], [1, 3]]);
    expect(cablePairs(2, 2, true)).toHaveLength(4);
  });

  it('traces everything connected to A through pass-through housings and cross-rack trunks when B is omitted', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 });
    const ends = new Set(r.links.flatMap((l) => [l.a, l.b]));
    expect(ends.has(key('r3', 'sw', 'qsfpdd/1'))).toBe(true);
    expect(ends.has(key('r1', 'sw2', 'qsfpdd/2'))).toBe(true);
    expect(r.links.map((l) => l.kind).sort()).toEqual(['cable', 'cable', 'cable', 'cross', 'pass', 'pass']);
  });

  it('keeps only paths to B and returns empty for an unconnected B', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    expect(r.links).toHaveLength(5);
    expect(r.links.some((l) => l.mediaId === 'dac-400g-qsfpdd')).toBe(false);
    expect(traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw4', portRef: 'qsfpdd/1' }] }).links).toEqual([]);
  });

  it('places A devices and their pass-through housings in column 0 and collapses rack blocks cleanly', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t: TopoTrace = { id: 't', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const open = traceDrawing(lib, designs, layout, t);
    expect(open.nodes.filter((n) => n.side === 'a').map((n) => n.label).sort()).toEqual(['FH1', 'SW1', 'SW2']);
    const colOf = (rackId: string, label: string) => open.nodes.find((n) => n.label === label && n.assignmentId === rackId)?.column;
    expect([colOf('r1', 'SW1'), colOf('r1', 'FH1'), colOf('r3', 'FH1'), colOf('r3', 'SW1')]).toEqual([0, 0, 1, 1]);
    expect(open.edges.find((e) => e.mediaId === 'dac-400g-qsfpdd')).toMatchObject({
      cables: 1,
      count: 1,
      media: lib.cableMedia.get('dac-400g-qsfpdd')!.name,
    });
    expect(new Set(open.edges.map((e) => `${e.a}|${e.b}|${e.mediaId}`)).size).toBe(open.edges.length);
    expect(open.edges.filter((e) => e.lane !== undefined).length).toBeGreaterThan(0);
    expect(open.racks.find((x) => x.key === 'r1@0')?.label).toBe('d1 · R1');

    const shut = traceDrawing(lib, designs, layout, t, new Set(['r1@0']));
    const n = shut.nodes.filter((x) => x.assignmentId === 'r1' && x.column === 0);
    expect(n).toHaveLength(1);
    expect(n[0]!.devices).toBe(3);
    expect(n[0]!.sub).toMatch(/2x .*1x /);
    expect(shut.edges.some((e) => e.lane !== undefined && e.a.includes('r1') && e.b.includes('r1'))).toBe(false);
    expect(shut.racks.find((x) => x.key === 'r1@0')).toMatchObject({ collapsed: true, devices: 3 });
  });

  it('merges racks of the same design in a column into one collapsible design block', () => {
    const l2 = {
      ...layout,
      assignments: [...layout.assignments, { id: 'r3b', rowId: 'x', startTile: 4, designId: 'd3', label: 'R3B' }],
      crossCables: [...layout.crossCables!, { id: 'xc2', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/2', connector: 1 }], to: [{ assignmentId: 'r3b', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
    } as DcLayout;
    const r = traceTopology(lib, designs, l2, { assignmentId: 'r1' });
    const t: TopoTrace = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const init = defaultCollapsed(lib, designs, l2, t);
    expect([...init]).toContain('design:d3@1');
    const d = traceDrawing(lib, designs, l2, t, init);
    expect(d.racks.find((x) => x.key === 'design:d3@1')).toMatchObject({ racks: 2, label: '2x d3' });
    expect(d.nodes.filter((n) => n.column === 1)).toHaveLength(1);
    expect(d.racks.filter((x) => x.key.endsWith('@1')).map((x) => x.key)).toEqual(['design:d3@1']);

    const open = traceDrawing(lib, designs, l2, t, new Set());
    const g = open.racks.find((x) => x.key === 'design:d3@1')!;
    const inner = open.racks.filter((x) => x.level === 1 && x.key.endsWith('@1'));
    expect(inner.map((x) => x.label).sort()).toEqual(['R3', 'R3B']);
    for (const blk of inner) expect(blk.x > g.x && blk.y > g.y && blk.x + blk.w < g.x + g.w && blk.y + blk.h < g.y + g.h).toBe(true);
  });

  it('moves a dragged top-level block with its devices and grows drawing bounds', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t: TopoTrace = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, t, new Set());
    const node = d.nodes.find((n) => n.assignmentId === 'r3')!;
    const blk = topBlockOf(d, node)!;
    expect(blk.assignmentId).toBe('r3');
    const m = moveBlocks(d, { [blk.key]: { dx: 50, dy: 400 } });
    expect(m.racks.find((x) => x.key === blk.key)).toMatchObject({ x: blk.x + 50, y: blk.y + 400 });
    expect(m.nodes.find((n) => n.key === node.key)).toMatchObject({ x: node.x + 50, y: node.y + 400 });
    expect(m.nodes.filter((n) => n.assignmentId === 'r1')).toEqual(d.nodes.filter((n) => n.assignmentId === 'r1'));
    expect(topBlockOf(m, m.nodes.find((n) => n.key === node.key)!)?.key).toBe(blk.key);
    expect(topBlockOf(m, m.racks.find((x) => x.key === blk.key)!)?.key).toBe(blk.key);
    expect(m.height).toBeGreaterThan(blk.y + 400 + blk.h);
  });

  it('counts cables by port when saved links omit a cable id, walks through peer devices, and stops at mgmt endpoints', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const withoutCableIds: TopoTrace = {
      id: 't',
      name: 'x',
      layoutId: 'l',
      a: { assignmentId: 'r1' },
      start: r.start,
      links: r.links.map((l) => {
        const copy = { ...l };
        delete copy.cable;
        return copy;
      }),
    };
    for (const t of [{ ...withoutCableIds, links: r.links }, withoutCableIds]) {
      const d = traceDrawing(lib, designs, layout, t, new Set());
      expect(d.edges.length).toBeGreaterThan(0);
      for (const e of d.edges) expect(e.cables).toBeGreaterThan(0);
    }

    const viaPeer = traceTopology(
      lib,
      designs,
      layout,
      { assignmentId: 'r1', ports: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }] },
      { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] },
    );
    expect(viaPeer.links.map((l) => l.kind).sort()).toEqual(['cable', 'cable', 'cable', 'cross', 'pass', 'pass']);

    const rackToRack = traceTopology(lib, designs, layout, { assignmentId: 'r1' }, { assignmentId: 'r3' });
    const devs = new Set(rackToRack.links.flatMap((l) => [l.a, l.b]).filter((k) => k.startsWith('r1#')).map((k) => k.split('#')[1]));
    expect([...devs].sort()).toEqual(['fh', 'sw', 'sw2']);

    expect(traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: [{ placementId: 'sw', portRef: 'mgmt/1' }] }).links).toEqual([]);
  });

  it('bypasses pass-through devices into direct links without linking two legs of a Y cable to each other', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    const by = bypassPassThrough(lib, r.links);
    expect(by).toHaveLength(1);
    expect(by[0]).toMatchObject({ a: key('r1', 'sw', 'qsfpdd/1'), b: key('r3', 'sw', 'qsfpdd/1'), kind: 'cross' });
    const t: TopoTrace = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1', ports: SW1 }, ...r };
    const d = traceDrawing(lib, designs, layout, t, new Set(), true);
    expect(d.nodes.map((n) => n.label).sort()).toEqual(['SW1', 'SW1']);
    expect(d.edges).toHaveLength(1);
    expect(d.nodes.map((n) => n.column).sort()).toEqual([0, 1]);

    const k = (pl: string, pr: string) => tracePortKey({ assignmentId: 'r', placementId: pl, portRef: pr });
    const yLinks = [
      { a: k('fh', 'fm1/1'), b: k('s1', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y' },
      { a: k('fh', 'fm1/1'), b: k('s2', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y' },
      { a: k('fh', 'fm1/1'), b: k('fh', 'rm1/1'), kind: 'pass' as const },
      { a: k('fh', 'rm1/1'), b: k('sw', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc-smf', cable: 't' },
    ];
    expect(bypassPassThrough(lib, yLinks).map((l) => [l.a, l.b].map((x) => x.split('#')[1]).sort().join('-')).sort()).toEqual(['s1-sw', 's2-sw']);
  });

  it('lists every cable port in rackPortLayout and omits uncabled devices including pass-through housings', () => {
    const portLayout = rackPortLayout(lib, d1);
    expect(portLayout.map((x) => x.placement.label)).toEqual(['FH1', 'SW2', 'SW1']);
    const swEntry = portLayout.find((x) => x.placement.id === 'sw')!;
    expect(swEntry.faces.flatMap((f) => f.groups).reduce((n, g) => n + g.count, 0)).toBeGreaterThanOrEqual(34);

    const uncb = rackDesign({
      id: 'uncb',
      name: 'Uncabled Rack',
      templateId: frame48.id,
      placements: [
        newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pp1', fhMpo.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      ],
    });
    const uncbDesigns: DesignLookup = (id) => (id === 'uncb' ? uncb : undefined);
    const uncbLayout = {
      id: 'l-uncb',
      assignments: [{ id: 'row2-03', rowId: 'row2', startTile: 2, designId: 'uncb', label: 'Row2-03' }],
      crossCables: [],
    } as unknown as DcLayout;

    const r = traceTopology(lib, uncbDesigns, uncbLayout, { assignmentId: 'row2-03' });
    expect(r.links).toEqual([]);
    const emptyTrace: TopoTrace = { id: 't-uncb', name: 'Row2-03 → all', layoutId: 'l-uncb', a: { assignmentId: 'row2-03' }, ...r };
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, emptyTrace, new Set(), false).nodes).toEqual([]);
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, emptyTrace, new Set(), true).nodes).toEqual([]);

    uncb.placements.push(newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    uncb.cables.push({ id: 'direct-1', from: [{ placementId: 'sw1', portRef: 'osfp/1' }], to: [{ placementId: 'srv1', portRef: 'be/1' }], route: 'left', mediaId: 'dac-800g', quantity: 1 });
    const rDirect = traceTopology(lib, uncbDesigns, uncbLayout, { assignmentId: 'row2-03' });
    expect(rDirect.links).toHaveLength(1);
    const tDirect: TopoTrace = { id: 't-dir', name: 'Row2-03 → all', layoutId: 'l-uncb', a: { assignmentId: 'row2-03' }, ...rDirect };
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, tDirect, new Set(), false).nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SW1']);
  });

  it('counts only cabled housing ports in trunk-only and partially patched structured cabling and hides cleanly', () => {
    const trunkPorts = Array.from({ length: 20 }, (_, i) => `rc1/${i + 1}`);
    const buildStructuredPair = (withPatchCords: boolean) => {
      const leaf = rackDesign({
        id: 'lfrk',
        name: 'Leaf Rack',
        templateId: frame48.id,
        placements: [
          { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }), groupSettings: { osfp: { reach: 'DR4' } } },
          newPlacement('pp1', fhMpo.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        ],
        crossRack: trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 })),
      });
      const gpu = rackDesign({
        id: 'gpur',
        name: 'GPU Rack',
        templateId: frame48.id,
        placements: [
          { ...newPlacement('srv1', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
          newPlacement('pp1', fhMpo.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        ],
        crossRack: trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 })),
      });
      if (withPatchCords) {
        for (let i = 1; i <= 4; i++) {
          leaf.cables.push({ id: `lc-${i}`, from: [{ placementId: 'sw1', portRef: `osfp/${i}` }], to: [{ placementId: 'pp1', portRef: `fc1/${i}` }], route: 'left', mediaId: 'mpo8-smf', quantity: 1 });
          gpu.cables.push({ id: `gc-${i}`, from: [{ placementId: 'pp1', portRef: `fc1/${i}` }], to: [{ placementId: 'srv1', portRef: `be/${i}` }], route: 'left', mediaId: 'mpo8-smf', quantity: 1 });
        }
      }
      const pairLayout = {
        id: 'l-sc',
        assignments: [
          { id: 'row1-01', rowId: 'row1', startTile: 0, designId: 'lfrk', label: 'Row1-01' },
          { id: 'row2-01', rowId: 'row2', startTile: 0, designId: 'gpur', label: 'Row2-01' },
        ],
        crossCables: [
          {
            id: 'trunk-1',
            mediaId: 'mpo8-160f-trunk-smf',
            from: trunkPorts.map((portRef) => ({ assignmentId: 'row1-01', placementId: 'pp1', portRef, connector: 1 })),
            to: trunkPorts.map((portRef) => ({ assignmentId: 'row2-01', placementId: 'pp1', portRef, connector: 1 })),
          },
        ],
      } as unknown as DcLayout;
      return { lookup: (id: string) => (id === 'lfrk' ? leaf : id === 'gpur' ? gpu : undefined), pairLayout };
    };

    const trunkOnly = buildStructuredPair(false);
    const rTrunk = traceTopology(lib, trunkOnly.lookup, trunkOnly.pairLayout, { assignmentId: 'row1-01' }, { assignmentId: 'row2-01' });
    expect(rTrunk.links).toHaveLength(20);
    expect(rTrunk.links.every((l) => l.kind === 'cross')).toBe(true);
    const tTrunk: TopoTrace = { id: 't-trunk', name: 'Row1-01 → Row2-01', layoutId: 'l-sc', a: { assignmentId: 'row1-01' }, b: { assignmentId: 'row2-01' }, ...rTrunk };
    expect(traceDrawing(lib, trunkOnly.lookup, trunkOnly.pairLayout, tTrunk, new Set(), false).nodes.map((n) => ({ key: n.key, side: n.side, ports: n.ports, column: n.column }))).toEqual([
      { key: 'row1-01#pp1', side: 'a', ports: 20, column: 0 },
      { key: 'row2-01#pp1', side: 'b', ports: 20, column: 1 },
    ]);
    const dTrunkHidden = traceDrawing(lib, trunkOnly.lookup, trunkOnly.pairLayout, tTrunk, new Set(), true);
    expect(dTrunkHidden.nodes).toEqual([]);
    expect(dTrunkHidden.edges).toEqual([]);
    expect(dTrunkHidden.racks).toEqual([]);

    const rSingleFront = traceTopology(lib, trunkOnly.lookup, trunkOnly.pairLayout, { assignmentId: 'row1-01', ports: [{ placementId: 'pp1', portRef: 'fc1/1' }] }, { assignmentId: 'row2-01' });
    expect(rSingleFront.links.map((l) => l.kind).sort()).toEqual(['cross', 'pass']);

    const patched = buildStructuredPair(true);
    const rPatched = traceTopology(lib, patched.lookup, patched.pairLayout, { assignmentId: 'row1-01' }, { assignmentId: 'row2-01' });
    expect(rPatched.links).toHaveLength(36);
    expect(rPatched.links.filter((l) => l.kind === 'cable')).toHaveLength(8);
    expect(rPatched.links.filter((l) => l.kind === 'cross')).toHaveLength(20);
    expect(rPatched.links.filter((l) => l.kind === 'pass')).toHaveLength(8);
    const tPatched: TopoTrace = { id: 't-patched', name: 'Row1-01 → Row2-01', layoutId: 'l-sc', a: { assignmentId: 'row1-01' }, b: { assignmentId: 'row2-01' }, ...rPatched };
    const dPatchedShown = traceDrawing(lib, patched.lookup, patched.pairLayout, tPatched, new Set(), false);
    expect(Object.fromEntries(dPatchedShown.nodes.map((n) => [n.key, n.ports]))).toEqual({
      'row1-01#sw1': 4,
      'row1-01#pp1': 24,
      'row2-01#pp1': 24,
      'row2-01#srv1': 4,
    });
    const dPatchedHidden = traceDrawing(lib, patched.lookup, patched.pairLayout, tPatched, new Set(), true);
    expect(dPatchedHidden.nodes.map((n) => ({ key: n.key, ports: n.ports, column: n.column }))).toEqual([
      { key: 'row1-01#sw1', ports: 4, column: 0 },
      { key: 'row2-01#srv1', ports: 4, column: 1 },
    ]);
    expect(dPatchedHidden.edges).toEqual([expect.objectContaining({ count: 4, cables: 4 })]);
  });

  it('traces dual-receptacle transceiver legs individually and matches DC BOM cable counts', () => {
    const spine = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: frame42.id,
      placements: [
        { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
        { ...newPlacement('sw2', sw800.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
      ],
    });
    expect(portConnectorCount(lib, spine, 'sw1', 'osfp/1')).toBe(2);

    const inRackPlan = planCable(
      lib,
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/1', connector: 2 }],
      [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw2', portRef: 'osfp/1', connector: 2 }],
      'mpo8-smf',
      'left',
    );
    expect(inRackPlan.error).toBeUndefined();
    inRackPlan.runs.forEach((run, idx) => spine.cables.push({ id: `ir-${idx + 1}`, ...run }));
    spine.crossRack = toggleCrossRack(
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      lib,
    ).crossRack;

    const row = addRowAfter(newLayout('dc-spine', 'DC Spine'));
    const baseSpineLayout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'r1', rowId: row.id!, startTile: 0, designId: 'spine-rack', label: 'Row1-01' },
        { id: 'r2', rowId: row.id!, startTile: 1, designId: 'spine-rack', label: 'Row1-02' },
      ],
    };
    const spineLookup: DesignLookup = (id) => (id === 'spine-rack' ? spine : undefined);
    const xPlan = planCrossCables(
      lib,
      spineLookup,
      baseSpineLayout,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      'mpo8-smf',
    );
    expect(xPlan.error).toBeUndefined();
    const spineLayout: DcLayout = { ...baseSpineLayout, crossCables: xPlan.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };

    const mpo8Qty = buildDcBom(lib, spineLookup, spineLayout).filter((l) => l.itemTypeId === 'mpo8-smf').reduce((s, l) => s + l.qty, 0);
    expect(mpo8Qty).toBe(6);

    const full = traceTopology(lib, spineLookup, spineLayout, { assignmentId: 'r1' });
    expect(full.links).toHaveLength(6);
    expect(full.links.filter((l) => l.kind === 'cable')).toHaveLength(4);
    expect(full.links.filter((l) => l.kind === 'cross')).toHaveLength(2);
    const drawing = traceDrawing(lib, spineLookup, spineLayout, { id: 'trace-spine', name: 'Row1-01 → all', layoutId: spineLayout.id, a: { assignmentId: 'r1' }, ...full }, new Set());
    expect(drawing.edges).toHaveLength(3);
    for (const e of drawing.edges) expect(e).toMatchObject({ cables: 2, count: 2 });

    const singleLegAB = traceTopology(
      lib,
      spineLookup,
      spineLayout,
      { assignmentId: 'r1', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }] },
      { assignmentId: 'r2', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 2 }] },
    );
    expect(singleLegAB.links).toHaveLength(4);
    expect(traceTopology(lib, spineLookup, spineLayout, { assignmentId: 'r1', ports: [{ placementId: 'sw1', portRef: 'osfp/3', connector: 2 }] }).links).toEqual([]);
  });

  it('drops deleted devices, cables, and cut downstream hops in traceDrawing and reconcileTrace while preserving customName', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const savedTrace: TopoTrace = { id: 't-stale', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };

    const layoutWithoutTrunk = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.id === 'r1' ? { ...a, label: 'Core-01' } : a)),
      crossCables: [],
    } as unknown as DcLayout;

    const dAfterCrossRemove = traceDrawing(lib, designs, layoutWithoutTrunk, savedTrace);
    expect(dAfterCrossRemove.nodes.some((n) => n.assignmentId === 'r3')).toBe(false);
    expect(dAfterCrossRemove.edges.some((e) => e.mediaId === 'mmc-smf')).toBe(false);

    const reconciled = reconcileTrace(lib, designs, layoutWithoutTrunk, savedTrace);
    expect(reconciled).toBeDefined();
    expect(reconciled!.name).toBe('Core-01 → all');
    expect(reconciled!.links.some((l) => l.kind === 'cross')).toBe(false);

    const customNamed = reconcileTrace(lib, designs, layoutWithoutTrunk, { ...savedTrace, name: 'Pinned Fabric View', customName: true });
    expect(customNamed?.name).toBe('Pinned Fabric View');

    const emptyD1: RackDesign = { ...d1, cables: [] };
    const emptyDesigns: DesignLookup = (id) => (id === 'd1' ? emptyD1 : designs(id));
    expect(traceDrawing(lib, emptyDesigns, layoutWithoutTrunk, savedTrace).edges).toEqual([]);
    expect(reconcileTrace(lib, emptyDesigns, layoutWithoutTrunk, savedTrace)).toBeUndefined();

    const d3WithoutSw = { ...d3, placements: d3.placements.filter((p) => p.id !== 'sw'), cables: [] };
    const lookupNoSw: DesignLookup = (id) => (id === 'd3' ? d3WithoutSw : designs(id));
    expect(traceTopology(lib, lookupNoSw, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] }).links).toEqual([]);
  });
});
