import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DEVICE_TEMPLATES } from '../device/templates';
import { Library } from '../library/library';
import { newOptic } from '../optics/factory';
import { emptyProject } from '../project/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { setGroupField } from '../topo/edit';
import {
  compatibleLinkCables,
  compatiblePoolOptics,
  hardwareProblems,
  isPoolOpticValid,
  topoHardware,
} from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { TopoBomActions, TopoBomPane } from '../../features/topo/topo-bom';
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

describe('Topo Builder Estimated BOM, Link BOM, and CSV exports on incompatible pool optics and unresolved device ports', () => {
  it('excludes incompatible and out-of-range pool optics and cables across Group breakdown, Device BOM, Link BOM, Typical power, Export BOM CSV, and Export Connections CSV after downsizing leaf Device type', () => {
    const customOptic = {
      ...newOptic('new-optic', 'module'),
      name: 'Acme 800G OSFP DR8',
      formFactor: 'OSFP',
      heatSink: 'IHS' as const,
      speedGbps: 800,
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      powerW: 16,
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      optics: [customOptic],
    });

    const initialYaml = `schema: dc-lab/topology@1
name: pod-fabric
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up:
        ports: osfp{1-64}
        optic: new-optic
  leaf:
    role: leaf
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-32}
        optic: new-optic
      up:
        ports: osfp{33-64}
        optic: new-optic
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-64}
        optic: new-optic
topo:
  - name: t0-leaf
    from: { group: t0, ports: up }
    to: { group: leaf, ports: down }
    pattern: { type: mesh, per_pair: 16 }
    cable: mpo16-smf
  - name: leaf-spine
    from: { group: leaf, ports: up }
    to: { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 16 }
    cable: mpo16-smf
`;

    // Baseline before downsizing leaf: 512 optics (8,192 W) + 8 switches (12,800 W) = 20,992 W, 256 cables.
    const v0 = parseVirtual(initialYaml);
    const hw0 = topoHardware(lib, v0);
    expect(hardwareProblems(lib, v0, hw0)).toEqual([]);
    const bom0 = estimateTopoBom(lib, v0, {}, hw0);
    expect(bom0.lines.find((l) => l.key === 'optic:new-optic')?.qty).toBe(512);
    expect(bom0.cableBom.map((r) => r.qty)).toEqual([128, 128]);

    // Downsize `leaf` from `64x800G OSFP Switch (2PSU)` to `32x400G QSFP-DD Switch`.
    const downsizedYaml = setGroupField(initialYaml, 'leaf', ['device_type'], 'switch-32x400g-qsfpdd');
    const v1 = parseVirtual(downsizedYaml);
    const hw1 = topoHardware(lib, v1);

    expect(hardwareProblems(lib, v1, hw1).map((p) => p.message)).toEqual([
      'group leaf: pool down: Acme 800G OSFP DR8 does not fit the QSFP-DD cages',
      'group leaf: pool up: Acme 800G OSFP DR8 cannot be used because pool up resolves no cages on 32x400G QSFP-DD Switch',
      'group leaf: pool up names osfp33 (and 31 more), 32x400G QSFP-DD Switch has no such port (32 data ports)',
    ]);

    // GroupPanel marks both `down` and `up` optics `(incompatible)`; `up` offers only `no optic`.
    const leafInspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={downsizedYaml}
        virtual={v1}
        hardware={hw1}
        selection={{ kind: 'group', name: 'leaf' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(leafInspHtml, 'Pool down optic')[1]).toBe('Acme 800G OSFP DR8 (incompatible)');
    expect(selectOptionsOf(leafInspHtml, 'Pool up optic')).toEqual([
      'no optic',
      'Acme 800G OSFP DR8 (incompatible)',
    ]);

    // LinkPanel marks `MPO-16F to MPO-16F SMF patch (16F, Type B)` as `(incompatible)` on both links.
    expect(compatibleLinkCables(lib, v1, v1.links[0], hw1)).toEqual([]);
    expect(compatibleLinkCables(lib, v1, v1.links[1], hw1)).toEqual([]);
    const link0InspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={downsizedYaml}
        virtual={v1}
        hardware={hw1}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(link0InspHtml, 'Link cable')).toEqual([
      'no cable',
      'MPO-16F to MPO-16F SMF patch (16F, Type B) (incompatible)',
    ]);

    // Estimate BOM:
    // - `leaf.down` resolves 32 QSFP-DD cages with 0 billed optics (incompatible OSFP module);
    // - `leaf.up` (`osfp{33-64}`) resolves 0 cages and 0 billed optics (never 2x past 32 switch ports);
    // - `Device BOM` bills only `t0` (128) + `spine` (128) = 256 optics (4,096 W, NOT 512 / 8,192 W);
    // - `Link BOM` sets `qty = 0` on both `t0-leaf` and `leaf-spine`.
    const bom1 = estimateTopoBom(lib, v1, {}, hw1);
    const leafEst = bom1.groups.find((g) => g.group.name === 'leaf')!;
    expect(leafEst.pools).toEqual([
      { pool: 'down', ports: 32, cages: 32, exact: true, optics: [] },
      { pool: 'up', ports: 32, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom1.cables).toEqual([]);
    expect(bom1.cableBom.map((r) => ({ link: r.link, cableId: r.cableId, perCable: r.perCable, qty: r.qty, derivation: r.derivation, totalW: r.totalW }))).toEqual([
      { link: 't0-leaf', cableId: 'mpo16-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'leaf-spine', cableId: 'mpo16-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
    ]);

    const opticLine = bom1.lines.find((l) => l.key === 'optic:new-optic')!;
    expect(opticLine).toMatchObject({
      qty: 256,
      unitW: 16,
      notes: ['t0 up 2 × 64 + spine down 2 × 64'],
    });

    // TopoBomPane SSR markup: StatGrid Optics = 256, Cables = 0, Typical power = 10.5 kW (6,400 W + 4,096 W),
    // and both `Hardware per group` and `Link BOM` mark incompatible optics & cables `(incompatible)`.
    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v1}
        hardware={hw1}
        source={downsizedYaml}
        settings={{}}
        filename="pod-fabric"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">256</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">0</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Typical power</div><div class="stat-value">10.50 kW</div>');
    expect(bomPaneHtml).toContain('Acme 800G OSFP DR8 (incompatible)');
    expect(bomPaneHtml).toContain('MPO-16F to MPO-16F SMF patch (16F, Type B) (incompatible)');

    // Export BOM CSV & Export Connections CSV via TopoBomActions:
    const downloads: { filename: string; text: string }[] = [];
    const actionsTree = TopoBomActions({
      lib,
      topo: v1,
      hardware: hw1,
      bom: bom1,
      filename: 'pod-fabric',
      download: (fn, text) => downloads.push({ filename: fn, text }),
    });
    findButtonByText(actionsTree, 'Export BOM CSV')!.onClick!();
    findButtonByText(actionsTree, 'Export Connections CSV')!.onClick!();

    expect(downloads[0].filename).toBe('pod-fabric-bom.csv');
    expect(downloads[0].text).toBe(unifiedTopoBomToCsv(lib, bom1));
    expect(downloads[0].text.split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '64x800G OSFP Switch (2PSU),Switch,Generic 64x800G OSFP Switch (2PSU),4,t0 2 + spine 2,1600,6400',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,4,leaf 4,0,0',
      'Acme 800G OSFP DR8,Optic,Generic Acme 800G OSFP DR8,256,t0 up 2 × 64 + spine down 2 × 64,16,4096',
    ]);

    // Export Connections CSV: streamTopoConnectionsCsv matches expandTopoConnections byte-for-byte,
    // omits incompatible leaf optics, omits unresolved Speed (no bogus 800G), and omits incompatible Cable / Cable ID / Cable PN.
    expect(downloads[1].filename).toBe('pod-fabric-connections.csv');
    const cablePnByLink = new Map(
      bom1.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const expanded = expandTopoConnections(lib, v1, hw1);
    expect(expanded).toHaveLength(256);
    expect(downloads[1].text).toBe(connectionsToCsv(expanded, cablePnByLink));
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v1, { hardware: hw1, cablePnByLink, targetChunkBytes: 512 })),
    ).toBe(downloads[1].text);

    const connLines = downloads[1].text.split('\n');
    expect(connLines[1]).toBe(
      '1,t0-leaf,t0-1,t0,tor,up,osfp1,osfp/1,1x800G,Acme 800G OSFP DR8,leaf-1,leaf,leaf,down,osfp1,,,,,,,',
    );
    expect(connLines[129]).toBe(
      '129,leaf-spine,leaf-1,leaf,leaf,up,osfp33,,,,spine-1,spine,spine,down,osfp1,osfp/1,1x800G,Acme 800G OSFP DR8,,,,',
    );
  });

  it('rejects wrong form-factor, wrong heat-sink, CPO optical-engine, under-speed breakout, and non-topology device pool optics even when all port numbers are in range', () => {
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-64');
    cpo.ports[0].count = 64;
    cpo.ports[0].cableGender = 'male';
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '2x400G', reach: '2xDR4' },
          els: { opticId: 'elsfp-laser' },
        },
        overrides: {},
      },
    ];

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cpo],
    });

    // 1. In-range 400G link (`t0` 400G -> `leaf` 32x400G QSFP-DD) where `leaf.down` has a 400G OSFP optic (`osfp-400g-dr4`, wrong form factor):
    const wrongFormFactorYaml = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      up: { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 }
  leaf:
    role: leaf
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      down: { ports: "qsfpdd{1-4}", optic: osfp-400g-dr4 }
topo:
  - name: t0-leaf
    from: { group: t0, ports: up }
    to: { group: leaf, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo12-smf
`;
    const vFf = parseVirtual(wrongFormFactorYaml);
    const hwFf = topoHardware(lib, vFf);
    // Ports resolve at 1x400G on both ends, yet `osfp-400g-dr4` does not fit QSFP-DD cages!
    expect(hwFf.get('leaf')?.ports.size).toBe(4);
    expect(isPoolOpticValid(lib, vFf.groups[1], 'down', hwFf.get('leaf'))).toBe(false);
    expect(compatibleLinkCables(lib, vFf, vFf.links[0], hwFf)).toEqual([]);
    const bomFf = estimateTopoBom(lib, vFf, {}, hwFf);
    expect(bomFf.groups[1].pools[0]).toMatchObject({ cages: 4, optics: [] });
    expect(bomFf.lines.find((l) => l.key === 'optic:osfp-400g-dr4')).toBeUndefined();
    expect(bomFf.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')?.qty).toBe(8);
    expect(bomFf.cableBom[0]).toMatchObject({ cableId: 'mpo12-smf', qty: 0 });
    expect(bomFf.cableBom[0].perCable).toBeUndefined();
    const ffRows = expandTopoConnections(lib, vFf, hwFf);
    expect(ffRows.every((r) => r.toOpticId === '' && r.toOpticName === '' && r.cableId === '' && r.speedGbps === 400)).toBe(true);

    // 2. CPO switch with stale pluggable `osfp-800g-2xdr4-ihs` on its optical-engine pool:
    //    bills 0 OSFP transceivers (while still billing ELSFP lasers) and rejects cables until `optic` is cleared.
    const cpoStaleOpticYaml = `device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-4}{a,b}", optic: osfp-800g-2xdr4-ihs }
  leaf:
    role: leaf
    count: 2
    device_type: acme-cpo-64
    ports:
      down: { ports: "p{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: t0-leaf
    from: { group: t0, ports: up }
    to: { group: leaf, ports: down }
    pattern: { type: mesh, per_pair: 4 }
    cable: mmc16-2xmpo8-y-smf
`;
    const vCpo = parseVirtual(cpoStaleOpticYaml);
    const hwCpo = topoHardware(lib, vCpo);
    expect(compatiblePoolOptics(lib, vCpo.groups[1], 'down')).toEqual([]);
    expect(compatibleLinkCables(lib, vCpo, vCpo.links[0], hwCpo)).toEqual([]);
    const bomCpo = estimateTopoBom(lib, vCpo, {}, hwCpo);
    // Only `t0` (1 × 4 = 4) bills `osfp-800g-2xdr4-ihs`; `leaf` bills its ELSFP lasers, not OSFP transceivers!
    expect(bomCpo.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(4);
    expect(bomCpo.lines.find((l) => l.key === 'optic:elsfp-laser')?.qty).toBeGreaterThan(0);
    expect(bomCpo.cableBom[0].qty).toBe(0);

    // Clearing the stale optic on `leaf.down` makes `mmc16-2xmpo8-y-smf` valid!
    const cpoCleanedYaml = setGroupField(cpoStaleOpticYaml, 'leaf', ['ports', 'down'], 'p{1-2}{a,b}');
    const vCpoClean = parseVirtual(cpoCleanedYaml);
    const hwCpoClean = topoHardware(lib, vCpoClean);
    expect(hardwareProblems(lib, vCpoClean, hwCpoClean)).toEqual([]);
    expect(compatibleLinkCables(lib, vCpoClean, vCpoClean.links[0], hwCpoClean).map((c) => c.id)).toContain('mmc16-2xmpo8-y-smf');
    expect(estimateTopoBom(lib, vCpoClean, {}, hwCpoClean).cableBom[0].qty).toBe(4);

    // 3. Downsizing `64x800G OSFP Switch` -> `32x800G OSFP Switch` with `down: osfp{1-32}` and `up: osfp{33-64}`:
    //    `down` bills 32 valid OSFP optics per switch (1x port count), `up` resolves 0 cages and bills 0 optics (never 2x!).
    const halfOutOfRangeOsfp = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs }
  leaf:
    role: leaf
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }
      up: { ports: "osfp{33-64}", optic: osfp-800g-dr8-ihs }
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
  - { name: leaf-spine, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`;
    const vHalf = parseVirtual(halfOutOfRangeOsfp);
    const hwHalf = topoHardware(lib, vHalf);
    const bomHalf = estimateTopoBom(lib, vHalf, {}, hwHalf);
    const leafHalf = bomHalf.groups.find((g) => g.group.name === 'leaf')!;
    expect(leafHalf.pools).toEqual([
      {
        pool: 'down',
        ports: 32,
        cages: 32,
        exact: true,
        optics: [{ opticId: 'osfp-800g-dr8-ihs', perDevice: 32, total: 128 }],
      },
      {
        pool: 'up',
        ports: 32,
        cages: 0,
        exact: true,
        optics: [],
      },
    ]);
    expect(bomHalf.cableBom.map((r) => r.qty)).toEqual([0, 0]);

    // 4. RHS heat-sink optic in IHS cage + under-speed 100G optic on 800G cage + non-topology PDU device_type: all bill 0 optics & 0 cables.
    const miscInvalidYaml = `device_set_groups:
  rhs_sw:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: "osfp{1-4}", optic: osfp-800g-2xdr4 }
  slow_sw:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: "osfp{1-4}", optic: osfp-400g-dr4 }
  pdu_grp:
    role: tor
    count: 2
    device_type: pdu-vertical-3ph
    ports:
      p: { ports: "etp{1-4}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: l1, from: { group: rhs_sw, ports: p }, to: { group: slow_sw, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: l2, from: { group: pdu_grp, ports: p }, to: { group: rhs_sw, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`;
    const vMisc = parseVirtual(miscInvalidYaml);
    const hwMisc = topoHardware(lib, vMisc);
    // `osfp-400g-dr4` (400G) is excluded from `compatiblePoolOptics` on `switch-64x800g-osfp` (all shipped profiles run 800G cages).
    expect(compatiblePoolOptics(lib, vMisc.groups[1], 'p').map((o) => o.id)).not.toContain('osfp-400g-dr4');
    const bomMisc = estimateTopoBom(lib, vMisc, {}, hwMisc);
    expect(bomMisc.lines.filter((l) => l.kind === 'optic')).toEqual([]);
    expect(bomMisc.cableBom.map((r) => r.qty)).toEqual([0, 0]);

    // 5. Partially out-of-range single pool (`osfp{1-64}` on 32-port `switch-32x800g-osfp`) caps cages & optics at 32 physical ports
    //    while keeping `osfp-800g-dr8-ihs` valid for the OSFP cages, rejecting link cables, and keeping streaming CSV byte-for-byte identical.
    const partialRangeYaml = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-32x800g-osfp
    ports:
      up: { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs }
  leaf:
    role: leaf
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`;
    const vPartial = parseVirtual(partialRangeYaml);
    const hwPartial = topoHardware(lib, vPartial);
    expect(isPoolOpticValid(lib, vPartial.groups[0], 'up', hwPartial.get('t0'))).toBe(true);
    const bomPartial = estimateTopoBom(lib, vPartial, {}, hwPartial);
    expect(bomPartial.groups[0].pools[0]).toEqual({
      pool: 'up',
      ports: 64,
      cages: 32,
      exact: true,
      optics: [{ opticId: 'osfp-800g-dr8-ihs', perDevice: 32, total: 64 }],
    });
    expect(bomPartial.cableBom[0].qty).toBe(0);
    const partialExpandedCsv = connectionsToCsv(expandTopoConnections(lib, vPartial, hwPartial));
    expect(decodeStream(streamTopoConnectionsCsv(lib, vPartial, { hardware: hwPartial }))).toBe(partialExpandedCsv);
  });
});
