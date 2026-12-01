import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import type { ItemVariant } from '../items/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { setGroupField, setLinkField } from '../topo/edit';
import {
  compatibleLinkCables,
  compatiblePoolOptics,
  hardwareProblems,
  isPoolOpticValid,
  resolveEffectivePoolOptic,
  resolveValidPoolOptic,
  topoHardware,
} from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { TopoBomActions, TopoBomPane } from '../../features/topo/topo-bom';
import { TopoEditor } from '../../features/topo/topo-editor';
import { TopoInspector } from '../../features/topo/topo-inspector';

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

function selectOptionsOf(html: string, ariaLabel: string): string[] {
  const escaped = ariaLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<select[^>]*aria-label="${escaped}"[^>]*>([\\s\\S]*?)<\\/select>`).exec(html);
  if (!match) return [];
  return [...match[1].matchAll(/<option[^>]*>([\s\S]*?)<\/option>/g)].map((m) => m[1]);
}

function findButtonByText(
  node: unknown,
  label: string,
): { disabled?: boolean; title?: string; onClick?: () => void } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonByText(child, label);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (typeof el.type === 'function') {
    return findButtonByText((el.type as (p: Record<string, unknown>) => unknown)(el.props ?? {}), label);
  }
  if (el.type === 'button' && el.props?.children === label) {
    return el.props as { disabled?: boolean; title?: string; onClick?: () => void };
  }
  return findButtonByText(el.props?.children, label);
}

describe('Topo Builder shared-cage breakout pools', () => {
  const dr4Sku: ItemVariant = {
    id: 'sku-2xdr4-16w',
    name: 'Acme 2xDR4+',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XDR4',
    properties: {},
    specs: { typicalW: 16 },
  };
  const fr4Sku: ItemVariant = {
    id: 'sku-2xfr4-15w',
    name: 'Acme 2xFR4',
    target: 'optic',
    itemId: 'osfp-800g-2xfr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XFR4',
    properties: {},
    specs: { typicalW: 15 },
  };
  const lib = new Library(SHIPPED_CATALOG, { ...emptyProject(), variants: [dr4Sku, fr4Sku] });

  it('counts inherited shared-cage transceivers on an earlier pool and preserves them on a later pool when an earlier pool is incompatible or partially un-opted', () => {
    const stripedPodUnsetDown = `topology: acme-pod
version: 1
device_set_groups:
  server:
    role: server
    count: 8
    device_type: switch-32x400g-qsfpdd
    ports:
      nic: qsfpdd1
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: osfp{1-4}a
      up:
        ports: osfp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down:
        ports: qsfpdd{1-8}
        optic: qsfpdd-400g-dr4
topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }
  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 4 }
    cable: mpo12-smf
`;
    const v = parseVirtual(stripedPodUnsetDown);
    const hw = topoHardware(lib, v);
    expect(v.problems).toEqual([]);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const bom = estimateTopoBom(lib, v, {}, hw);
    const t0Est = bom.groups.find((g) => g.group.name === 't0')!;
    expect(t0Est.profileName).toBe('All 2x400G, 2xDR4');
    expect(t0Est.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 0,
        exact: true,
        optics: [],
      },
    ]);

    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      ['device:switch-32x400g-qsfpdd', 9, 'server 8 + spine 1'],
      ['device:switch-64x800g-osfp', 2, 't0 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-dr4', 8, 'spine down 1 × 8'],
    ]);

    const bomWithSku = estimateTopoBom(
      lib,
      v,
      { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w', 'osfp-800g-2xfr4-ihs': 'sku-2xfr4-15w' } },
      hw,
    );
    expect(bomWithSku.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 down 2 × 4'],
    });

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={stripedPodUnsetDown}
        settings={{}}
        filename="acme-pod"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">16</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');
    expect(bomPaneHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">4</td><td class="num">4</td><td>800G OSFP 2xDR4+ IHS</td><td class="num">8</td>');
    expect(bomPaneHtml).toContain('<td>up</td><td class="num">400G</td><td class="num">4</td><td class="num">0</td><td>800G OSFP 2xDR4+ IHS</td><td class="num"></td>');

    const downloads: { filename: string; text: string }[] = [];
    const actionsTree = TopoBomActions({
      lib,
      topo: v,
      hardware: hw,
      bom,
      filename: 'acme-pod',
      download: (fn, text) => downloads.push({ filename: fn, text }),
    });
    findButtonByText(actionsTree, 'Export BOM CSV')!.onClick!();
    findButtonByText(actionsTree, 'Export Connections CSV')!.onClick!();

    expect(downloads[0].text.split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,9,server 8 + spine 1,0,0',
      '64x800G OSFP Switch (2PSU),Switch,Generic 64x800G OSFP Switch (2PSU),2,t0 2,1600,3200',
      '800G OSFP 2xDR4+ IHS,Optic,Generic 800G OSFP 2xDR4+ IHS,8,t0 down 2 × 4,0,0',
      '400G QSFP-DD DR4,Optic,Generic 400G QSFP-DD DR4,8,spine down 1 × 8,0,0',
      'server-t0 (no cable),Cable,,8,server-t0 8,0,0',
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,t0-spine 8,0,0',
    ]);

    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const expanded = expandTopoConnections(lib, v, hw);
    expect(downloads[1].text).toBe(connectionsToCsv(expanded, cablePnByLink));
    expect(decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink }))).toBe(downloads[1].text);
    expect(expanded.slice(8).every((r) => r.fromOpticId === 'osfp-800g-2xdr4-ihs' && r.cableId === 'mpo12-smf')).toBe(
      true,
    );

    // Setting an incompatible optic on `t0.down` (`qsfpdd-400g-dr4` in OSFP cages) flags `down` while keeping `t0.up`'s
    // 8 x `800G OSFP 2xDR4+ IHS` transceivers and `t0-spine`'s 8 x `MPO-12` cables intact!
    const badDownYaml = setGroupField(
      stripedPodUnsetDown,
      't0',
      ['ports', 'down'],
      { ports: 'osfp{1-4}a', optic: 'qsfpdd-400g-dr4' },
      { block: true },
    );
    const vBadDown = parseVirtual(badDownYaml);
    const hwBadDown = topoHardware(lib, vBadDown);
    expect(hardwareProblems(lib, vBadDown, hwBadDown).map((p) => p.message)).toEqual([
      'group t0: pool down: 400G QSFP-DD DR4 does not fit the OSFP cages',
    ]);
    const bomBadDown = estimateTopoBom(lib, vBadDown, {}, hwBadDown);
    expect(bomBadDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      { pool: 'down', ports: 4, speedGbps: 400, cages: 0, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);
    expect(bomBadDown.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(bomBadDown.cableBom[1].qty).toBe(8);

    // Partial cage overlap (`down: osfp{1-8}a` unset, `up: osfp{1-4}b` with `2xDR4+`) counts 8 unique cages total
    // (`4` unpopulated on `down`, `4` populated with `2xDR4+` on `up`), and two unset pools never double-count cages.
    const partialOverlap = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, device_type: switch-32x400g-qsfpdd, ports: { nic: qsfpdd1 } }
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: osfp{1-8}a
      up: { ports: "osfp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: switch-32x400g-qsfpdd, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`);
    const partialBom = estimateTopoBom(lib, partialOverlap, {});
    expect(partialBom.groups[1].pools).toEqual([
      { pool: 'down', ports: 8, speedGbps: 400, cages: 4, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);

    const bothUnset = setGroupField(partialOverlap.groups.length ? stripedPodUnsetDown : '', 't0', ['ports', 'up'], 'osfp{1-4}b');
    const vBothUnset = parseVirtual(bothUnset.replace('    cable: mpo12-smf\n', ''));
    expect(estimateTopoBom(lib, vBothUnset, {}).groups[1].pools.map((p) => [p.pool, p.cages, p.optics.length])).toEqual([
      ['down', 4, 0],
      ['up', 0, 0],
    ]);
  });

  it('flags conflicting transceivers on shared physical cages and excludes conflicting optics and cables from BOM and CSV exports', () => {
    const conflictingYaml = `topology: acme-pod
version: 1
device_set_groups:
  server:
    role: server
    count: 8
    device_type: switch-32x400g-qsfpdd
    ports:
      nic:
        ports: qsfpdd1
        optic: qsfpdd-400g-dr4
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-4}a
        optic: osfp-800g-2xdr4-ihs
      up:
        ports: osfp{1-4}b
        optic: osfp-800g-2xfr4-ihs
  spine:
    role: spine
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down:
        ports: qsfpdd{1-8}
        optic: qsfpdd-400g-fr4
topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 4 }
    cable: lc-smf
`;
    const v = parseVirtual(conflictingYaml);
    const hw = topoHardware(lib, v);
    const problems = [...v.problems, ...hardwareProblems(lib, v, hw)];
    expect(problems.map((p) => p.message)).toEqual([
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp/1 (and 3 more)',
    ]);

    const editorHtml = renderToStaticMarkup(<TopoEditor value={conflictingYaml} problems={problems} onChange={() => {}} />);
    expect(editorHtml).not.toContain('No problems.');
    expect(editorHtml).toContain(
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp/1 (and 3 more)',
    );

    const t0Group = v.groups.find((g) => g.name === 't0')!;
    expect(isPoolOpticValid(lib, t0Group, 'down', hw.get('t0'))).toBe(true);
    expect(isPoolOpticValid(lib, t0Group, 'up', hw.get('t0'))).toBe(false);
    expect(compatiblePoolOptics(lib, t0Group, 'up', hw.get('t0')?.device, hw.get('t0')).map((o) => o.id)).toEqual([
      'osfp-800g-2xdr4-ihs',
    ]);
    expect(compatibleLinkCables(lib, v, v.links[1], hw)).toEqual([]);

    // GroupPanel marks `Pool up optic` as `(incompatible)` and offers only `no optic` + `800G OSFP 2xDR4+ IHS`.
    const t0InspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={conflictingYaml}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(t0InspHtml, 'Pool up optic')).toEqual([
      'no optic',
      '800G OSFP 2xFR4 IHS (incompatible)',
      '800G OSFP 2xDR4+ IHS',
    ]);

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      ['device:switch-32x400g-qsfpdd', 9, 'server 8 + spine 1'],
      ['device:switch-64x800g-osfp', 2, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 8, 'server nic 8 × 1'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-fr4', 8, 'spine down 1 × 8'],
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:osfp-800g-2xfr4-ihs')).toBeUndefined();
    expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty, r.totalW])).toEqual([
      ['server-t0', 'mpo12-smf', 8, 0],
      ['t0-spine', 'lc-smf', 0, 0],
    ]);

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={conflictingYaml}
        settings={{}}
        filename="acme-pod"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('800G OSFP 2xFR4 IHS (incompatible)');
    expect(bomPaneHtml).toContain('LC to LC SMF duplex patch (2F) (incompatible)');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).not.toContain('800G OSFP 2xFR4 IHS');
    expect(bomCsv).not.toContain('LC to LC SMF duplex patch (2F)');
    expect(bomCsv).toContain('"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,server-t0 8,0,0');

    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    // `server-t0` rows keep valid `800G OSFP 2xDR4+ IHS` and `server-t0-01..08` MPO-12 cables:
    expect(conns.slice(0, 8).every((c) => c.toOpticId === 'osfp-800g-2xdr4-ihs' && c.cableId === 'mpo12-smf')).toBe(true);
    // `t0-spine` rows omit the conflicting `800G OSFP 2xFR4 IHS` transceiver and bill 0 LC cables:
    expect(
      conns.slice(8).every(
        (c) =>
          c.fromDevicePort.startsWith('osfp/') &&
          c.fromOpticId === '' &&
          c.fromOpticName === '' &&
          c.toOpticId === 'qsfpdd-400g-fr4' &&
          c.speedGbps === 400 &&
          c.cableInstanceId === '' &&
          c.cableId === '' &&
          c.cableName === '',
      ),
    ).toBe(true);

    const connCsv = connectionsToCsv(conns, cablePnByLink);
    expect(decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 }))).toBe(
      connCsv,
    );

    // Aligning `t0.up` to `osfp-800g-2xdr4-ihs` (and `spine.down` to `qsfpdd-400g-dr4` + `mpo12-smf`) resolves all problems,
    // keeps `800G OSFP 2xDR4+ IHS` at 8 (shared across `down` and `up`), and bills 16 MPO-12 cables!
    const alignedYaml = conflictingYaml
      .replace('optic: osfp-800g-2xfr4-ihs', 'optic: osfp-800g-2xdr4-ihs')
      .replace('optic: qsfpdd-400g-fr4', 'optic: qsfpdd-400g-dr4')
      .replace('cable: lc-smf', 'cable: mpo12-smf');
    const vAligned = parseVirtual(alignedYaml);
    const hwAligned = topoHardware(lib, vAligned);
    expect(hardwareProblems(lib, vAligned, hwAligned)).toEqual([]);
    const alignedBom = estimateTopoBom(lib, vAligned, {}, hwAligned);
    expect(alignedBom.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(alignedBom.cableBom.map((r) => r.qty)).toEqual([8, 8]);
  });

  it('catches cross-prefix shared-cage optic conflicts, untyped shared-cage optic conflicts, and DAC cables on cages occupied by sibling pool optics', () => {
    // 1. Cross-prefix (`etp1a` vs `osfp1b` -> both resolve to `osfp/1` on `switch-64x800g-osfp`) + 3rd pool spanning two conflicting owners:
    const crossPrefixYaml = `device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      p1: { ports: etp1a, optic: osfp-800g-2xdr4-ihs }
      p2: { ports: osfp2a, optic: osfp-800g-2xfr4-ihs }
      p3: { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs }
`;
    const vCross = parseVirtual(crossPrefixYaml);
    const hwCross = topoHardware(lib, vCross);
    expect(hardwareProblems(lib, vCross, hwCross).map((p) => p.message)).toEqual([
      'group t0: pool p3: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool p1 on cage osfp/1',
    ]);
    // `p3` spans `osfp/1` (`2xDR4+`) and `osfp/2` (`2xFR4`), so no single optic can satisfy both cages at once:
    expect(compatiblePoolOptics(lib, vCross.groups[0], 'p3', hwCross.get('t0')?.device, hwCross.get('t0'))).toEqual([]);

    // 2. Untyped group (`no device_type`) with conflicting optics on `osfp{1-2}a` vs `osfp{1-2}b`:
    const untypedConflict = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    ports:
      down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs }
  spine:
    role: spine
    count: 1
    ports:
      down: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    expect(hardwareProblems(lib, untypedConflict).map((p) => p.message)).toEqual([
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp1 (and 1 more)',
    ]);
    expect(estimateTopoBom(lib, untypedConflict, {}).cableBom[0].qty).toBe(0);

    // 3. Direct-attach copper cable on an optic-free pool sharing physical cages with a sibling pool that sets an optic:
    const dacCableId = 'dac-800g';
    const vDac = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      nic: osfp1a
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: osfp1a
      up: { ports: osfp1b, optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: ${dacCableId} }
`);
    expect(hardwareProblems(lib, vDac).map((p) => p.message)).toEqual([
      `server-t0: ${lib.cableMedia.get(dacCableId)!.name} plugs into the cage itself, so t0 up takes no optic on cage osfp/1`,
    ]);
    expect(compatibleLinkCables(lib, vDac, vDac.links[0])).toEqual([]);
    expect(estimateTopoBom(lib, vDac, {}).cableBom[0].qty).toBe(0);
  });

  it('inherits valid shared-cage transceivers on optic-less sibling breakout pools for links, Link BOM, and CSV exports, and filters Pool optic choices by breakout mode and any sibling cage owner', () => {
    const stripedPodYaml = `topology: acme-striped-pod
version: 1

device_set_groups:
  server:
    role: server
    count: 8
    device_type: switch-32x400g-qsfpdd
    ports:
      nic:
        ports: p1
        optic: qsfpdd-400g-dr4

  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: etp{1-4}a
      up:
        ports: etp{1-4}b
        optic: osfp-800g-2xdr4-ihs

  spine:
    role: spine
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down:
        ports: p{1-8}
        optic: qsfpdd-400g-dr4

topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }

  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 4 }
    cable: mpo12-smf
`;
    const v = parseVirtual(stripedPodYaml);
    const hw = topoHardware(lib, v);
    expect(v.problems).toEqual([]);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const t0Group = v.groups.find((g) => g.name === 't0')!;
    expect(resolveValidPoolOptic(lib, t0Group, 'down', hw.get('t0'))).toBeUndefined();
    expect(resolveEffectivePoolOptic(lib, t0Group, 'down', hw.get('t0'))?.id).toBe('osfp-800g-2xdr4-ihs');

    // `Pool down optic` filters against both `2x400G` breakout mode and later sibling owner `up` (`osfp-800g-2xdr4-ihs`),
    // while `Pool up optic` (sole explicit owner) offers the 6 `2x400G`-capable IHS transceivers and excludes 1x800G optics:
    const t0InspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={stripedPodYaml}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(t0InspHtml, 'Pool down optic')).toEqual([
      'no optic',
      '800G OSFP 2xDR4+ IHS',
    ]);
    expect(selectOptionsOf(t0InspHtml, 'Pool up optic')).toEqual([
      'no optic',
      '800G OSFP 2xDR4 LPO IHS',
      '800G OSFP 2xDR4+ IHS',
      '800G OSFP 2xFR4 IHS',
      '800G OSFP 2xLR4 IHS',
      '800G OSFP 2xLR4-6 IHS',
      '800G OSFP 2xSR4 IHS',
    ]);

    // Reversed pool declaration order (`up` before `down`) yields identical `Pool down optic` and `Pool up optic` choices:
    const reversedPoolsYaml = stripedPodYaml.replace(
      '      down: etp{1-4}a\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs',
      '      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs\n      down: etp{1-4}a',
    );
    const vRev = parseVirtual(reversedPoolsYaml);
    const hwRev = topoHardware(lib, vRev);
    const t0RevInspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={reversedPoolsYaml}
        virtual={vRev}
        hardware={hwRev}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(t0RevInspHtml, 'Pool down optic')).toEqual(selectOptionsOf(t0InspHtml, 'Pool down optic'));
    expect(selectOptionsOf(t0RevInspHtml, 'Pool up optic')).toEqual(selectOptionsOf(t0InspHtml, 'Pool up optic'));
    expect(resolveEffectivePoolOptic(lib, vRev.groups[1], 'down', hwRev.get('t0'))?.id).toBe('osfp-800g-2xdr4-ihs');

    // `server-t0` offers the exact same compatible MPO patch & shuffle cables in `topo.left-bottom.link-editor` and `topo.bottom.link-bom`
    // as when `down` explicitly duplicates `optic: osfp-800g-2xdr4-ihs`:
    const expectedServerT0CableOptions = [
      'no cable',
      '2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)',
      '4x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)',
      '4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ];
    const link0InspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={stripedPodYaml}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(link0InspHtml, 'Link cable')).toEqual(expectedServerT0CableOptions);

    const bom0 = estimateTopoBom(lib, v, {}, hw);
    expect(bom0.cableBom[0]).toMatchObject({
      link: 'server-t0',
      fromOpticId: 'qsfpdd-400g-dr4',
      toMode: '2x400G',
      toOpticId: 'osfp-800g-2xdr4-ihs',
      links: 8,
      qty: 0,
    });
    const bomPane0Html = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={stripedPodYaml}
        settings={{}}
        filename="acme-striped-pod"
        onChange={() => {}}
      />,
    );
    expect(selectOptionsOf(bomPane0Html, 'Cable for server-t0')).toEqual(expectedServerT0CableOptions);
    expect(bomPane0Html).not.toContain('800G OSFP 2xDR4+ IHS (incompatible)');

    // Selecting `cable: mpo12-smf` on `server-t0` validates with 0 problems, keeps OPTICS = 24, and brings CABLES to 16:
    const cabledYaml = setLinkField(stripedPodYaml, 0, ['cable'], 'mpo12-smf');
    const vCabled = parseVirtual(cabledYaml);
    const hwCabled = topoHardware(lib, vCabled);
    expect(hardwareProblems(lib, vCabled, hwCabled)).toEqual([]);

    const bomCabled = estimateTopoBom(lib, vCabled, {}, hwCabled);
    expect(bomCabled.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      ['device:switch-32x400g-qsfpdd', 9, 'server 8 + spine 1'],
      ['device:switch-64x800g-osfp', 2, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 16, 'server nic 8 × 1 + spine down 1 × 8'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
    ]);
    expect(bomCabled.cableBom.map((r) => [r.link, r.toOpticId, r.cableId, r.perCable, r.qty])).toEqual([
      ['server-t0', 'osfp-800g-2xdr4-ihs', 'mpo12-smf', 1, 8],
      ['t0-spine', 'qsfpdd-400g-dr4', 'mpo12-smf', 1, 8],
    ]);

    const cabledBomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vCabled}
        hardware={hwCabled}
        source={cabledYaml}
        settings={{}}
        filename="acme-striped-pod"
        onChange={() => {}}
      />,
    );
    expect(cabledBomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">24</div>');
    expect(cabledBomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">16</div>');
    expect(cabledBomPaneHtml).not.toContain('not set');

    expect(unifiedTopoBomToCsv(lib, bomCabled).split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,9,server 8 + spine 1,0,0',
      '64x800G OSFP Switch (2PSU),Switch,Generic 64x800G OSFP Switch (2PSU),2,t0 2,1600,3200',
      '400G QSFP-DD DR4,Optic,Generic 400G QSFP-DD DR4,16,server nic 8 × 1 + spine down 1 × 8,0,0',
      '800G OSFP 2xDR4+ IHS,Optic,Generic 800G OSFP 2xDR4+ IHS,8,t0 down 2 × 4,0,0',
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",16,server-t0 8 + t0-spine 8,0,0',
    ]);

    const cablePnByLink = new Map(
      bomCabled.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, vCabled, hwCabled);
    expect(conns).toHaveLength(16);
    expect(
      conns.slice(0, 8).every(
        (c) =>
          c.toOpticId === 'osfp-800g-2xdr4-ihs' &&
          c.toOpticName === '800G OSFP 2xDR4+ IHS' &&
          c.cableId === 'mpo12-smf' &&
          c.cableInstanceId.startsWith('server-t0-'),
      ),
    ).toBe(true);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, vCabled, { hardware: hwCabled, cablePnByLink, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, cablePnByLink));

    // Partial cage overlap (`down: etp{1-8}a` unset while `up` only populates `etp{1-4}b`) does NOT inherit across empty cages `osfp/5..8`,
    // while `Pool down optic` still restricts choices to `up`'s `800G OSFP 2xDR4+ IHS`:
    const partialOverlapYaml = `device_set_groups:
  server:
    role: server
    count: 16
    device_type: switch-32x400g-qsfpdd
    ports:
      nic: { ports: p1, optic: qsfpdd-400g-dr4 }
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: etp{1-8}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
`;
    const vPartial = parseVirtual(partialOverlapYaml);
    const hwPartial = topoHardware(lib, vPartial);
    expect(resolveEffectivePoolOptic(lib, vPartial.groups[1], 'down', hwPartial.get('t0'))).toBeUndefined();
    expect(
      compatiblePoolOptics(lib, vPartial.groups[1], 'down', hwPartial.get('t0')?.device, hwPartial.get('t0')).map(
        (o) => o.id,
      ),
    ).toEqual(['osfp-800g-2xdr4-ihs']);
    expect(hardwareProblems(lib, vPartial, hwPartial).map((p) => p.message)).toEqual([
      'server-t0: MPO-12F to MPO-12F SMF patch (12F, Type B) needs an optic in t0 down',
    ]);

    // 4x200G breakout excludes both 1x800G single-port optics and 2x LC WDM optics (`2xFR4` / `2xLR4`),
    // and authoring a 1x800G optic (`osfp-800g-dr8-ihs`) on a 2x400G pool flags the breakout mismatch while preserving sibling pools:
    const v4x200 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: etp{1-4}{a-d}
`);
    const hw4x200 = topoHardware(lib, v4x200);
    expect(
      compatiblePoolOptics(lib, v4x200.groups[0], 'down', hw4x200.get('t0')?.device, hw4x200.get('t0')).map(
        (o) => o.id,
      ),
    ).toEqual(['osfp-800g-2xdr4-lpo-ihs', 'osfp-800g-2xdr4-ihs', 'osfp-800g-2xsr4-ihs']);

    const badSingleLaneOnBreakout = setGroupField(
      stripedPodYaml,
      't0',
      ['ports', 'down'],
      { ports: 'etp{1-4}a', optic: 'osfp-800g-dr8-ihs' },
      { block: true },
    );
    const vBadMode = parseVirtual(badSingleLaneOnBreakout);
    const hwBadMode = topoHardware(lib, vBadMode);
    expect(hardwareProblems(lib, vBadMode, hwBadMode).map((p) => p.message)).toEqual([
      'group t0: pool down: 800G OSFP DR8 IHS does not support 2x400G breakout',
    ]);
    const bomBadMode = estimateTopoBom(lib, vBadMode, {}, hwBadMode);
    expect(bomBadMode.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(bomBadMode.cableBom[1].qty).toBe(8);
  });

  it('bills all occupied shared-cage transceivers and displays inherited pool optics when an un-opted sibling breakout pool uses more cages than the opted pool', () => {
    const oversubPodYaml = `topology: acme-oversub-pod
version: 1

device_set_groups:
  server:
    role: server
    count: 8
    device_type: switch-32x400g-qsfpdd
    ports:
      nic:
        ports: p{1-2}
        optic: qsfpdd-400g-dr4
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: etp{1-4}a
      up:
        ports: etp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      down:
        ports: p{1-2}
        optic: qsfpdd-400g-dr4

topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;

    const v = parseVirtual(oversubPodYaml);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const settings = { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w' } };
    const bom = estimateTopoBom(lib, v, settings, hw);
    const t0Est = bom.groups.find((g) => g.group.name === 't0')!;
    expect(t0Est.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      {
        pool: 'up',
        ports: 2,
        speedGbps: 400,
        cages: 0,
        exact: true,
        optics: [],
      },
    ]);

    expect(bom.lines.map((l) => [l.key, l.qty, l.unitW, l.notes[0]])).toEqual([
      ['device:switch-32x400g-qsfpdd', 10, 0, 'server 8 + spine 2'],
      ['device:switch-64x800g-osfp', 2, 1600, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 12, 0, 'server nic 8 × 1 + spine down 2 × 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 16, 't0 down 2 × 4'],
    ]);

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={oversubPodYaml}
        settings={settings}
        filename="acme-oversub-pod"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('<div class="stat-label">Devices</div><div class="stat-value">12</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Links</div><div class="stat-value">12</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">20</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">12</div>');
    // 2 switches × 1,600 W + 8 OSFP transceivers × 16 W = 3,328 W (3.33 kW)
    expect(bomPaneHtml).toContain('<div class="stat-label">Typical power</div><div class="stat-value">3.33 kW</div>');
    expect(bomPaneHtml).not.toContain('not set');
    expect(bomPaneHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">4</td><td class="num">4</td><td>800G OSFP 2xDR4+ IHS</td><td class="num">8</td>');
    expect(bomPaneHtml).toContain('<td>up</td><td class="num">400G</td><td class="num">2</td><td class="num">0</td><td>800G OSFP 2xDR4+ IHS</td><td class="num"></td>');
    expect(bomPaneHtml).toContain('<td class="num">8</td><td>t0 down 2 × 4</td><td class="num">16 W</td><td class="num">128 W</td>');

    expect(unifiedTopoBomToCsv(lib, bom).split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,10,server 8 + spine 2,0,0',
      '64x800G OSFP Switch (2PSU),Switch,Generic 64x800G OSFP Switch (2PSU),2,t0 2,1600,3200',
      '400G QSFP-DD DR4,Optic,Generic 400G QSFP-DD DR4,12,server nic 8 × 1 + spine down 2 × 2,0,0',
      '800G OSFP 2xDR4+ IHS,Optic,Acme SKU-2XDR4,8,t0 down 2 × 4,16,128',
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",12,server-t0 8 + t0-spine 4,0,0',
    ]);

    // Reversing pool declaration order (`up` declared before `down`) still deduplicates shared cages `osfp/1..2` on `up`,
    // counts `down`'s extra shared cages `osfp/3..4`, and bills all 8 transceivers across `t0`:
    const upFirstYaml = oversubPodYaml.replace(
      `    ports:\n      down: etp{1-4}a\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs`,
      `    ports:\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs\n      down: etp{1-4}a`,
    );
    const vUpFirst = parseVirtual(upFirstYaml);
    const hwUpFirst = topoHardware(lib, vUpFirst);
    expect(hardwareProblems(lib, vUpFirst, hwUpFirst)).toEqual([]);
    const bomUpFirst = estimateTopoBom(lib, vUpFirst, settings, hwUpFirst);
    expect(bomUpFirst.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'up',
        ports: 2,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
    ]);
    expect(bomUpFirst.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 up 2 × 2 + t0 down 2 × 2'],
    });
    const upFirstHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vUpFirst}
        hardware={hwUpFirst}
        source={upFirstYaml}
        settings={settings}
        filename="acme-oversub-pod"
        onChange={() => {}}
      />,
    );
    expect(upFirstHtml).not.toContain('not set');
    expect(upFirstHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">20</div>');

    // Upper-bound (`≤`) port fill on `t0 down` (16 server-t0 links against 4-port `down` pools) still reports all 4 cages
    // (`≤ 4`, never `≤ 2`) and bills all 8 shared OSFP transceivers (`OPTICS = 28` total):
    const meshDownYaml = setLinkField(oversubPodYaml, 0, ['pattern', 'type'], 'mesh');
    const vMeshDown = parseVirtual(meshDownYaml);
    const hwMeshDown = topoHardware(lib, vMeshDown);
    const bomMeshDown = estimateTopoBom(lib, vMeshDown, {}, hwMeshDown);
    expect(bomMeshDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: false,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      {
        pool: 'up',
        ports: 2,
        speedGbps: 400,
        cages: 0,
        exact: true,
        optics: [],
      },
    ]);
    const meshDownHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vMeshDown}
        hardware={hwMeshDown}
        source={meshDownYaml}
        settings={{}}
        filename="acme-oversub-pod"
        onChange={() => {}}
      />,
    );
    expect(meshDownHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">28</div>');
    expect(meshDownHtml).not.toContain('not set');
    expect(meshDownHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">≤ 4</td><td class="num">≤ 4</td><td>800G OSFP 2xDR4+ IHS</td><td class="num">≤ 8</td>');

    // Even when the explicit-optic sibling pool (`up`) has 0 active links, `down` still inherits and bills all 8 transceivers:
    const downOnlyYaml = oversubPodYaml.replace(
      `  - name: t0-spine\n    from: { group: t0,    ports: up }\n    to:   { group: spine, ports: down }\n    pattern: { type: mesh, per_pair: 1 }\n    cable: mpo12-smf\n`,
      '',
    );
    const vDownOnly = parseVirtual(downOnlyYaml);
    const hwDownOnly = topoHardware(lib, vDownOnly);
    expect(hardwareProblems(lib, vDownOnly, hwDownOnly)).toEqual([]);
    const bomDownOnly = estimateTopoBom(lib, vDownOnly, {}, hwDownOnly);
    expect(bomDownOnly.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      notes: ['t0 down 2 × 4'],
    });
  });
});
