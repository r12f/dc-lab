import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DEVICE_TEMPLATES } from '../device/templates';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { setLinkField } from '../topo/edit';
import { compatibleLinkCables, hardwareProblems, orientLinkCable, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { TopoBomPane } from '../../features/topo/topo-bom';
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

describe('Topo Builder optical shuffle and breakout per-pair fiber capacity when per_pair is 1', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('rejects 2x2, 4x2, and 4x4 MPO-8 shuffles on 2x400G links (8 fibers/link > 2-4 fibers/pair) across dropdowns, Problems, BOM, and Connections CSV', () => {
    const yaml4x4On2x400g = `device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      up:
        ports: osfp{1-2}{a,b}
        optic: osfp-800g-2xdr4-ihs
  t1:
    role: leaf
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-2}{a,b}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;
    const v = parseVirtual(yaml4x4On2x400g);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);

    // Only 1x1 MPO-8 / MPO-12 patch cords deliver all 8 fibers of a 400G DR4 receptacle per pair.
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual([
      'mpo12-smf',
      'mpo8-smf',
    ]);

    for (const shufId of ['mpo8-2x2-shuffle-smf', 'mpo8-4x2-shuffle-smf', 'mpo8-4x4-shuffle-smf'] as const) {
      const shuf = lib.cableMedia.get(shufId)!;
      expect(orientLinkCable(lib, v, v.links[0], shuf, hw).problem).toBe(
        `t0-t1: ${shuf.name} carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair`,
      );
    }

    expect(hardwareProblems(lib, v, hw)).toEqual([
      {
        message:
          't0-t1: 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair',
      },
    ]);

    // Inspector Link editor & Link BOM mark the configured shuffle `(incompatible)` and offer only valid patches.
    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={yaml4x4On2x400g}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    const expectedDropdown = [
      'no cable',
      '4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) (incompatible)',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ];
    expect(selectOptionsOf(inspHtml, 'Link cable')).toEqual(expectedDropdown);

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={yaml4x4On2x400g}
        settings={{}}
        filename="shuffle-2x400g"
        onChange={() => {}}
      />,
    );
    expect(selectOptionsOf(bomPaneHtml, 'Cable for t0-t1')).toEqual(expectedDropdown);

    // BOM bills 0 invalid shuffles, and Connections CSV leaves Cable ID / Cable / Cable PN blank.
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.cables).toEqual([]);
    expect(bom.cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-4x4-shuffle-smf', links: 16, qty: 0, derivation: '' },
    ]);
    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).not.toContain('mpo8-4x4-shuffle-smf');
    expect(bomCsv).not.toContain('DC-CBL-MPO8-4X4-SMF');

    const shufPn = new Map(bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']));
    const connCsv = connectionsToCsv(expandTopoConnections(lib, v, hw), shufPn);
    const streamedCsv = decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink: shufPn }));
    expect(streamedCsv).toBe(connCsv);
    const connLines = connCsv.trim().split(/\r?\n/);
    expect(connLines).toHaveLength(17);
    for (const row of connLines.slice(1)) {
      expect(row.endsWith(',400G,,,')).toBe(true);
    }

    // Switching to `mpo8-smf` resolves all problems and assigns 16 independent 1x1 patch cables.
    const validYaml = setLinkField(yaml4x4On2x400g, 0, ['cable'], 'mpo8-smf');
    const vValid = parseVirtual(validYaml);
    const hwValid = topoHardware(lib, vValid);
    expect(hardwareProblems(lib, vValid, hwValid)).toEqual([]);
    const validBom = estimateTopoBom(lib, vValid, {}, hwValid);
    expect(validBom.cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-smf', links: 16, perCable: 1, qty: 16, derivation: 't0-t1 16' },
    ]);
    const patchPn = new Map(
      validBom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const validConnCsv = connectionsToCsv(expandTopoConnections(lib, vValid, hwValid), patchPn);
    expect(decodeStream(streamTopoConnectionsCsv(lib, vValid, { hardware: hwValid, cablePnByLink: patchPn }))).toBe(
      validConnCsv,
    );
    expect(validConnCsv).toContain(
      ',400G,t0-t1-01,"MPO-8F to MPO-8F SMF patch (8F, Type B)","Generic MPO-8F to MPO-8F SMF patch (8F, Type B)"',
    );
    expect(validConnCsv).toContain(
      ',400G,t0-t1-16,"MPO-8F to MPO-8F SMF patch (8F, Type B)","Generic MPO-8F to MPO-8F SMF patch (8F, Type B)"',
    );
  });

  it('offers only 2x2 MPO-8 shuffle on 4x200G 2x2 receptacle meshes and rejects 4x4 and 4x2 shuffles (4 fibers/link > 2 fibers/pair)', () => {
    const yaml4x4On4x200g = `device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      up:
        ports: osfp1{a-d}
        optic: osfp-800g-2xdr4-ihs
  t1:
    role: leaf
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp1{a-d}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;
    const v = parseVirtual(yaml4x4On4x200g);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);

    // Each 200G link consumes 4 fibers (lpr = 2); the link fans out 2x2 across MPO-12 receptacles,
    // so `mpo8-2x2-shuffle-smf` (4F/pair) is the unique valid cable while `4x2` and `4x4` (2F/pair) and `1x1` fail.
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual([
      'mpo8-2x2-shuffle-smf',
    ]);

    for (const shufId of ['mpo8-4x2-shuffle-smf', 'mpo8-4x4-shuffle-smf'] as const) {
      const shuf = lib.cableMedia.get(shufId)!;
      expect(orientLinkCable(lib, v, v.links[0], shuf, hw).problem).toBe(
        `t0-t1: ${shuf.name} carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair`,
      );
    }

    expect(hardwareProblems(lib, v, hw)).toEqual([
      {
        message:
          't0-t1: 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair',
      },
    ]);

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.cables).toEqual([]);
    expect(bom.cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-4x4-shuffle-smf', links: 16, qty: 0, derivation: '' },
    ]);
    const shufPn = new Map(bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']));
    const connCsv = connectionsToCsv(expandTopoConnections(lib, v, hw), shufPn);
    expect(decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink: shufPn }))).toBe(connCsv);
    for (const row of connCsv.trim().split(/\r?\n/).slice(1)) {
      expect(row.endsWith(',200G,,,')).toBe(true);
    }

    // Selecting `mpo8-2x2-shuffle-smf` validates cleanly with Qty = 4 (`16 ÷ 4`).
    const validYaml = setLinkField(yaml4x4On4x200g, 0, ['cable'], 'mpo8-2x2-shuffle-smf');
    const vValid = parseVirtual(validYaml);
    const hwValid = topoHardware(lib, vValid);
    expect(hardwareProblems(lib, vValid, hwValid)).toEqual([]);
    const validBom = estimateTopoBom(lib, vValid, {}, hwValid);
    expect(validBom.cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-2x2-shuffle-smf', links: 16, perCable: 4, qty: 4, derivation: 't0-t1 16 ÷ 4' },
    ]);
    const shuf2x2Pn = new Map(
      validBom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const validConnCsv = connectionsToCsv(expandTopoConnections(lib, vValid, hwValid), shuf2x2Pn);
    expect(decodeStream(streamTopoConnectionsCsv(lib, vValid, { hardware: hwValid, cablePnByLink: shuf2x2Pn }))).toBe(
      validConnCsv,
    );
    expect(validConnCsv).toContain(
      ',200G,t0-t1-01,"2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)","Generic 2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)"',
    );
    expect(validConnCsv).toContain(
      ',200G,t0-t1-04,"2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)","Generic 2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)"',
    );
    expect(validConnCsv).not.toContain('t0-t1-05');
  });

  it('rejects 4x2 shuffle on 2x200G even when the peer group has no device_type yet, and handles 1x800G 2xDR4+ and CPO MMC-16 Y-cables', () => {
    // 1. Asymmetric `mpo8-4x2-shuffle-smf` only populates 4 of 8 fibers on its 4x MPO-8 end (2F per pair = 1/4 of a DR4 port),
    // so a `2x200G` (`lpr = 2`, 4F/link) source rejects `mpo8-4x2-shuffle-smf` even when the peer group is untyped (`toLpr = undefined`).
    const vUntypedPeer = parseVirtual(`device_set_groups:
  srv:
    role: server
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      nic:
        ports: osfp1{a-d}
        optic: osfp-800g-2xdr4-ihs
  t0:
    role: tor
    count: 2
    ports:
      down:
        ports: p{1-2}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: srv-t0
    from: { group: srv, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
`);
    const hwUntyped = topoHardware(lib, vUntypedPeer);
    expect(orientLinkCable(lib, vUntypedPeer, vUntypedPeer.links[0], lib.cableMedia.get('mpo8-4x2-shuffle-smf')!, hwUntyped).problem)
      .toContain('carries at most 0 lanes per receptacle pair, srv nic → t0 down runs 1 link per pair');
    expect(orientLinkCable(lib, vUntypedPeer, vUntypedPeer.links[0], lib.cableMedia.get('mpo8-2x2-shuffle-smf')!, hwUntyped).problem)
      .toBeUndefined();

    // 2. Dual-receptacle `1x800G` on `osfp-800g-2xdr4-ihs` (`lpr = 0.5, phys = 2`) accepts `mpo12-smf` / `mpo8-smf` (2 patches/link)
    // and rejects `mpo8-2x2-shuffle-smf`, `mpo8-4x2-shuffle-smf`, and `mpo8-4x4-shuffle-smf`.
    const vDual800 = parseVirtual(`device_set_groups:
  s0:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up:
        ports: osfp{1-2}
        optic: osfp-800g-2xdr4-ihs
  s1:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-2}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: s0-s1
    from: { group: s0, ports: up }
    to: { group: s1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    const hwDual800 = topoHardware(lib, vDual800);
    expect(compatibleLinkCables(lib, vDual800, vDual800.links[0], hwDual800).map((c) => c.id)).toEqual([
      'mpo12-smf',
      'mpo8-smf',
    ]);

    // 3. CPO `1x800G` (`MMC-16`, 16F, `lpr = 1, phys = 1`) <-> OSFP `1x800G 2xDR4+` (`2x MPO-12`, `lpr = 0.5, phys = 2`)
    // accepts `mmc16-2xmpo8-y-smf` (16F split into 2x 8F legs of the same 800G link) and rejects `mmc16-2x-to-mpo8-4x-shuffle-smf` (4F/pair).
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-sw-64');
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '1x800G', reach: '2xDR4' },
        },
        overrides: {},
      },
    ];
    const cpoLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cpo],
    });
    const vCpo800 = parseVirtual(`device_set_groups:
  cpo:
    role: leaf
    count: 2
    device_type: cpo-sw-64
    ports:
      up: p{1-2}
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: osfp{1-2}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: cpo-spine
    from: { group: cpo, ports: up }
    to: { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mmc16-2xmpo8-y-smf
`);
    const hwCpo800 = topoHardware(cpoLib, vCpo800);
    expect(hardwareProblems(cpoLib, vCpo800, hwCpo800)).toEqual([]);
    expect(
      orientLinkCable(cpoLib, vCpo800, vCpo800.links[0], cpoLib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hwCpo800).problem,
    ).toContain('carries at most 0 lanes per receptacle pair');
    expect(estimateTopoBom(cpoLib, vCpo800, {}, hwCpo800).cableBom).toMatchObject([
      { link: 'cpo-spine', cableId: 'mmc16-2xmpo8-y-smf', links: 4, perCable: 1, qty: 4 },
    ]);
  });
});
