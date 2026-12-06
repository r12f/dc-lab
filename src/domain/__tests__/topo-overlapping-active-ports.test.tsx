import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { setGroupField } from '../topo/edit';
import { compatibleLinkCables, hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { TopoBomPane } from '../../features/topo/topo-bom';
import { TopoEditor } from '../../features/topo/topo-editor';

function decodeStream(chunks: Iterable<{ chunk: Uint8Array }>): string {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const { chunk } of chunks) {
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts.join('');
}

describe('Topo Builder overlapping and duplicate active port validation', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('flags cross-pool overlapping active ports in Problems, preserves first-pool ownership in Port grids, and prevents double-wiring in Link BOM and Connections CSV', () => {
    const overlapYaml = `schema: dc-lab/topology@1
name: Leaf-Spine Pool Overlap
device_set_groups:
  server:
    role: server
    count: 4
    device_type: gpu-server-8ru-4x800g
    ports:
      nic:
        ports: be{1-2}
        optic: osfp-800g-dr4-ihs
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-4}
        optic: osfp-800g-dr4-ihs
      up:
        ports: osfp{4-7}
        optic: osfp-800g-dr4-ihs
  t1:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-4}
        optic: osfp-800g-dr4-ihs
topo:
  - name: srv-t0
    from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo12-smf
`;

    const v = parseVirtual(overlapYaml);
    const hw = topoHardware(lib, v);
    const problems = [...v.problems, ...hardwareProblems(lib, v, hw)];
    expect(problems.map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps pool down (osfp/4)',
    ]);

    const editorHtml = renderToStaticMarkup(<TopoEditor value={overlapYaml} problems={problems} onChange={() => {}} />);
    expect(editorHtml).not.toContain('No problems.');
    expect(editorHtml).toContain('group t0: pool up: port osfp4 overlaps pool down (osfp/4)');

    // Port grids on `t0`: bottom `down` grid owns and colors all 4 cells (`osfp1..osfp4` -> link 0 `srv-t0`),
    // while top `up` grid marks `osfp4` as owned by `down` (`other: 'down'`) and colors `osfp5..osfp7` for `t0-t1`.
    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    const t0Box = diagram.boxes.find((b) => b.group.name === 't0')!;
    const bottomGrid = t0Box.grids.find((g) => g.side === 'bottom')!;
    const topGrid = t0Box.grids.find((g) => g.side === 'top')!;
    expect(bottomGrid.pools).toEqual([{ name: 'down', ports: 4, used: 4, slots: 1 }]);
    expect(bottomGrid.cells.filter((c) => c.pool === 'down').map((c) => [c.port, c.link])).toEqual([
      ['osfp1', 0],
      ['osfp2', 0],
      ['osfp3', 0],
      ['osfp4', 0],
    ]);
    expect(topGrid.cells.find((c) => c.port === 'osfp4')).toMatchObject({
      port: 'osfp4',
      other: 'down',
      otherUsed: true,
    });
    expect(topGrid.cells.filter((c) => c.pool === 'up').map((c) => [c.port, c.link])).toEqual([
      ['osfp5', 1],
      ['osfp6', 1],
      ['osfp7', 1],
    ]);

    // Link BOM: `srv-t0` (`t0.down`) stays valid with 8 cables; `t0-t1` (`t0.up`) is blocked (`qty = 0`).
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toContain('mpo12-smf');
    expect(compatibleLinkCables(lib, v, v.links[1], hw)).toEqual([]);

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.cableBom.map((r) => [r.link, r.qty])).toEqual([
      ['srv-t0', 8],
      ['t0-t1', 0],
    ]);

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        settings={{}}
        filename="leaf-spine-overlap"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('MPO-12F to MPO-12F SMF patch (12F, Type B) (incompatible)');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).toContain(
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,srv-t0 8,0,0',
    );

    // Connections CSV: physical port `osfp/4` on `t0-1` and `t0-2` is wired ONCE (on `srv-t0`), never double-wired on `t0-t1`.
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    const t01Osfp4Rows = conns.filter(
      (r) =>
        (r.fromDeviceId === 't0-1' && r.fromDevicePort === 'osfp/4') ||
        (r.toDeviceId === 't0-1' && r.toDevicePort === 'osfp/4'),
    );
    expect(t01Osfp4Rows).toHaveLength(1);
    expect(t01Osfp4Rows[0].linkName).toBe('srv-t0');

    // Row 9 (`t0-1` `up` `osfp4`, colliding slot 0) omits `fromDevicePort`, `fromMode`, `fromOpticName`, `speedGbps`, and cable;
    // Row 10 (`t0-1` `up` `osfp5`, non-colliding slot 1) resolves `osfp/5` while keeping `t0-t1` cable empty.
    expect(conns[8]).toMatchObject({
      index: 9,
      linkName: 't0-t1',
      fromDeviceId: 't0-1',
      fromPool: 'up',
      fromPoolPort: 'osfp4',
      fromDevicePort: '',
      fromMode: '',
      fromOpticId: '',
      fromOpticName: '',
      toDeviceId: 't1-1',
      toDevicePort: 'osfp/1',
      speedGbps: undefined,
      cableInstanceId: '',
      cableId: '',
      cableName: '',
    });
    expect(conns[9]).toMatchObject({
      index: 10,
      linkName: 't0-t1',
      fromDeviceId: 't0-1',
      fromPool: 'up',
      fromPoolPort: 'osfp5',
      fromDevicePort: 'osfp/5',
      fromMode: '1x800G',
      fromOpticId: 'osfp-800g-dr4-ihs',
      speedGbps: 800,
      cableInstanceId: '',
      cableId: '',
      cableName: '',
    });

    const expectedCsv = connectionsToCsv(conns, cablePnByLink);
    expect(decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 }))).toBe(
      expectedCsv,
    );

    // Fixing `t0.up` to `osfp{5-8}` clears all problems and restores 32 transceivers + 16 cables.
    const fixedYaml = setGroupField(overlapYaml, 't0', ['ports', 'up', 'ports'], 'osfp{5-8}');
    const vFixed = parseVirtual(fixedYaml);
    const hwFixed = topoHardware(lib, vFixed);
    expect(hardwareProblems(lib, vFixed, hwFixed)).toEqual([]);
    const fixedBom = estimateTopoBom(lib, vFixed, {}, hwFixed);
    expect(fixedBom.lines.find((l) => l.key === 'optic:osfp-800g-dr4-ihs')?.qty).toBe(32);
    expect(fixedBom.cableBom.map((r) => r.qty)).toEqual([8, 8]);
  });

  it('catches intra-pool duplicate active ports, untyped pool overlaps, cross-prefix aliases, whole-vs-lane overlaps, and 1-lane OCS repeats while preserving breakout cages and multi-fiber passive housings', () => {
    // 1. Intra-pool duplicate active ports (`down: [osfp{1-2}, osfp{2-3}]` and triple repeat `[osfp1, osfp1, osfp1]`):
    const intraDupYaml = `device_set_groups:
  server:
    role: server
    count: 4
    device_type: gpu-server-8ru-4x800g
    ports:
      nic: { ports: be1, optic: osfp-800g-dr4-ihs }
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: [osfp{1-2}, osfp{2-3}]
        optic: osfp-800g-dr4-ihs
topo:
  - name: srv-t0
    from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const vIntra = parseVirtual(intraDupYaml);
    const hwIntra = topoHardware(lib, vIntra);
    expect(hardwareProblems(lib, vIntra, hwIntra).map((p) => p.message)).toEqual([
      'group t0: pool down: duplicate port osfp2 (osfp/2)',
    ]);
    const bomIntra = estimateTopoBom(lib, vIntra, {}, hwIntra);
    expect(bomIntra.groups[1].pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 800,
        cages: 3,
        exact: true,
        optics: [{ opticId: 'osfp-800g-dr4-ihs', perDevice: 3, total: 3 }],
      },
    ]);
    expect(bomIntra.cableBom[0].qty).toBe(0);
    const connsIntra = expandTopoConnections(lib, vIntra, hwIntra);
    expect(connsIntra.map((r) => [r.toPoolPort, r.toDevicePort, r.cableId])).toEqual([
      ['osfp1', 'osfp/1', ''],
      ['osfp2', 'osfp/2', ''],
      ['osfp2', '', ''],
      ['osfp3', 'osfp/3', ''],
    ]);
    expect(decodeStream(streamTopoConnectionsCsv(lib, vIntra, { hardware: hwIntra, targetChunkBytes: 128 }))).toBe(
      connectionsToCsv(connsIntra),
    );

    const vTriple = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: [osfp1, osfp1, osfp1]
`);
    expect(hardwareProblems(lib, vTriple).map((p) => p.message)).toEqual([
      'group t0: pool down: duplicate port osfp1 (osfp/1)',
    ]);

    // 2. Untyped groups (`device_type` omitted): cross-pool, zero-padded alias, whole-vs-lane, and intra-pool:
    const vUntyped = parseVirtual(`device_set_groups:
  sw_cross:
    role: tor
    count: 2
    ports:
      down: osfp{1-4}
      up: osfp{4-7}
  sw_padded:
    role: leaf
    count: 1
    ports:
      down: osfp{01-04}
      up: osfp{4-7}
  sw_lane:
    role: spine
    count: 1
    ports:
      down: osfp{1-4}
      up: osfp{4-7}a
  sw_intra:
    role: server
    count: 2
    ports:
      nic: [be{1-2}, be{2-3}]
  pp_ok:
    role: patch-panel
    count: 1
    ports:
      front: [mpo1, mpo1]
      rear: mpo{2-3}
`);
    expect(hardwareProblems(lib, vUntyped).map((p) => p.message)).toEqual([
      'group sw_cross: pool up: port osfp4 overlaps pool down',
      'group sw_padded: pool up: port osfp4 overlaps osfp04 in pool down',
      'group sw_lane: pool up: port osfp4a overlaps osfp4 in pool down',
      'group sw_intra: pool nic: duplicate port be2',
    ]);

    // 3. Cross-prefix aliases on typed switch (`etp4` + `osfp4` -> `osfp/4`, `etp1a` + `osfp1a` -> `osfp/1 (lane a)`)
    //    and 1-lane OCS LC ports (`ocs-64x64` `lc1` duplicated in-pool and `lc4` shared cross-pool):
    const vAliasedAndOcs = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: etp{1-4}
      up: osfp{4-7}
  t1:
    role: leaf
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: etp1a
      up: osfp1a
  ocs:
    role: ocs
    count: 1
    device_type: ocs-64x64
    ports:
      west: [lc1, lc1, lc4]
      east: lc{4-5}
`);
    expect(hardwareProblems(lib, vAliasedAndOcs).map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps etp4 in pool down (osfp/4)',
      'group t1: pool up: port osfp1a overlaps etp1a in pool down (osfp/1 (lane a))',
      'group ocs: pool west: duplicate port lc1 (lc/1)',
      'group ocs: pool east: port lc4 overlaps pool west (lc/4)',
    ]);

    // 4. DAC on valid first pool `down: osfp{1-4}` is NOT blamed when `up: osfp{4-7}` illegally overlaps `osfp4` with an optic:
    const vDacFirst = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      nic: osfp{1-2}
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: osfp{1-4}
      up: { ports: "osfp{4-7}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: dac-800g }
`);
    expect(hardwareProblems(lib, vDacFirst).map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps pool down (osfp/4)',
    ]);
    expect(estimateTopoBom(lib, vDacFirst, {}).cableBom[0].qty).toBe(4);

    // 5. Distinct breakout lanes (`osfp1a` vs `osfp1b`) and distinct multi-connector passive receptacles (`fm1_1a` vs `fm1_1b`, `[fm1_1, fm1_1]`) remain valid:
    const vValidShared = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }
      up: { ports: "osfp{1-2}b", optic: osfp-800g-2xdr4-ihs }
  fh:
    role: patch-panel
    count: 1
    device_type: fiber-housing-80xmmc16
    ports:
      front_a: [fm1_1a, fm1_1a]
      front_b: [fm1_1b, fm1_1b]
      rear: rm1_{1-4}
`);
    expect(hardwareProblems(lib, vValidShared)).toEqual([]);
  });
});
