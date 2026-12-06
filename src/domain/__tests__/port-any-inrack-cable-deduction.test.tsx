import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { cableRunEndOrientation, compatibleWiredLegsByPort } from '../design/cabling';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { activeCableW, portItemCounts, unwiredPortCableLegs } from '../design/optics';
import type { CableRun, RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { crossPairLengths, planCrossCables } from '../layout/cross-cables';
import { computeFloorPlan } from '../layout/floor-plan';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';

const acmeAecSku: ItemVariant = {
  id: 'acme-aec-800g',
  name: 'Acme ACME-AEC-800G',
  target: 'cable',
  itemId: 'aec-800g',
  vendor: 'Acme',
  model: 'ACME-AEC-800G',
  specs: { typicalW: 10 },
  properties: {},
};

const breakoutAec4x100: CableMedia = {
  ...newCable('vendora-400g-4x100g-aec'),
  name: 'VendorA 400G 4x100G AEC',
  type: 'aec',
  speedGbps: 400,
  powerWPerEnd: 10,
  ends: {
    a: { count: 1, connector: 'QSFP-DD' },
    b: { count: 4, connector: 'QSFP28' },
  },
};

describe('Port: any (`portRef = ""`) in-rack cable runs deduct wired endpoints from port-attached cables and active power', () => {
  it('deducts all 128 OSFP AEC ports across SW1 and SW2 on a Quantity = 64 Port: any run across designer.right.bom-metrics, CSV export, and layout.right.bom-metrics', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      variants: [acmeAecSku],
    });

    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    const baseDesign = newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-48ru-600', 'ASW');
    baseDesign.placements.push(
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
      {
        ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
    );
    baseDesign.bomItems = { 'aec-800g': acmeAecSku.id };

    // 1. Baseline before in-rack cable run: 2 switches (3.20 kW typ / 5.60 kW max) + 128 unwired AEC ends (1.28 kW) = 4.48 kW / 6.88 kW
    const baselineMetrics = computeRackMetrics(lib, baseDesign);
    expect(baselineMetrics.typicalW).toBe(4480);
    expect(baselineMetrics.maxW).toBe(6880);
    expect(baselineMetrics.warnings).toEqual([]);

    const baselineBom = buildRackBom(lib, baseDesign);
    expect(baselineBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({
      qty: 128,
      unitW: 10,
      vendorModel: 'Acme ACME-AEC-800G',
    });

    // 2. Add Quantity = 64 `Port: any` (`portRef = ''`) in-rack cable run between SW1 and SW2:
    const bulkRun: CableRun = {
      id: 'c-bulk-64',
      mediaId: 'aec-800g',
      itemId: acmeAecSku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      quantity: 64,
    };
    const wiredDesign: RackDesign = { ...baseDesign, cables: [bulkRun] };

    expect(designIssues(lib, wiredDesign).count).toBe(0);
    for (const pid of ['sw1', 'sw2']) {
      const p = wiredDesign.placements.find((x) => x.id === pid)!;
      const counts = portItemCounts(lib, swDef, p, wiredDesign);
      expect([...counts.cables.entries()]).toEqual([]);
      expect([...counts.cablePlugs.entries()]).toEqual([]);
      expect(activeCableW(lib, wiredDesign, swDef, p)).toBe(0);
      expect(unwiredPortCableLegs(lib, wiredDesign, pid, 'osfp/1')).toBeUndefined();
      expect(unwiredPortCableLegs(lib, wiredDesign, pid, 'osfp/64')).toBeUndefined();
    }

    // Rack Designer metrics remain 4.48 kW typical / 6.88 kW max (never double-billed to 5.76 kW / 8.16 kW)
    const wiredMetrics = computeRackMetrics(lib, wiredDesign);
    expect(wiredMetrics.typicalW).toBe(4480);
    expect(wiredMetrics.maxW).toBe(6880);
    expect(wiredMetrics.cordTypicalW).toBe(4480);
    expect(wiredMetrics.cordMaxW).toBe(6880);
    expect(wiredMetrics.busbarTypicalW).toBe(0);
    expect(wiredMetrics.busbarMaxW).toBe(0);
    expect(wiredMetrics.warnings).toEqual([]);

    // Rack Designer flat & tree BOM and CSV export bill ONLY `In-rack cables -> 800G OSFP AEC 1 m` (Qty 64, 1.28 kW)
    const wiredFlatBom = buildRackBom(lib, wiredDesign);
    expect(wiredFlatBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    const inRackLine = wiredFlatBom.find((l) => l.itemTypeId === 'aec-800g')!;
    expect(inRackLine).toMatchObject({
      item: '800G OSFP AEC 1 m',
      vendorModel: 'Acme ACME-AEC-800G',
      qty: 64,
      unitW: 20,
      itemFixed: true,
    });
    expect(lineTotalW(inRackLine)).toBe(1280);
    expect(wiredFlatBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(4480);

    const wiredTree = buildRackBomTree(lib, wiredDesign)!;
    const frameNode = wiredTree.children.find((n) => n.key === 'frame')!;
    const swNode = frameNode.children.find((n) => n.line?.itemTypeId === 'switch-64x800g-osfp')!;
    expect(swNode.line).toMatchObject({ qty: 2, unitW: 1600 });
    expect(swNode.children).toEqual([]);
    const cablesNode = wiredTree.children.find((n) => n.key === 'cables')!;
    expect(cablesNode.children).toHaveLength(1);
    expect(cablesNode.children[0]!.line).toMatchObject({
      item: '800G OSFP AEC 1 m',
      qty: 64,
      unitW: 20,
    });
    expect(treeLines(wiredTree).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(4480);

    const rackCsv = bomTreeToCsv(wiredTree);
    expect(rackCsv).toContain('2,800G OSFP AEC 1 m,Cable,Acme ACME-AEC-800G,64,,20,1280,');
    expect(rackCsv).not.toContain('port-attached');
    expect(rackCsv).not.toContain(',128,');

    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={wiredDesign} />);
    expect(rackSummaryHtml).toContain('4.48 kW');
    expect(rackSummaryHtml).toContain('6.88 kW');
    expect(rackSummaryHtml).toContain('800G OSFP AEC 1 m');
    expect(rackSummaryHtml).not.toContain('5.76 kW');
    expect(rackSummaryHtml).not.toContain('8.16 kW');

    // 3. DC Layout (`layout.right.bom-metrics`) reports 4.48 kW / 6.88 kW and bills ONLY the 64 in-rack cables
    const designs = (id: string) => (id === wiredDesign.id ? wiredDesign : undefined);
    const r1 = addRowAfter(newLayout('hall-1', 'Hall 1'));
    const layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], wiredDesign.id).layout;

    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.rackCount).toBe(1);
    expect(dcMetrics.typicalW).toBe(4480);
    expect(dcMetrics.maxW).toBe(6880);
    expect(dcMetrics.rows[0]?.typicalW).toBe(4480);
    expect(dcMetrics.warnings).toEqual([]);

    const dcGroups = buildDcBomGroups(lib, designs, layout);
    expect(dcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    const dcCableLines = dcGroups.inRack.filter((l) => l.kind === 'cable');
    expect(dcCableLines).toHaveLength(1);
    expect(dcCableLines[0]).toMatchObject({
      item: '800G OSFP AEC 1 m',
      vendorModel: 'Acme ACME-AEC-800G',
      qty: 64,
      unitW: 20,
    });

    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);
    expect(bomToCsv(dcBom)).not.toContain('port-attached');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcSummaryHtml).toContain('4.48 kW');
    expect(dcSummaryHtml).toContain('6.88 kW');
    expect(dcSummaryHtml).toContain('4.48 kW / 400.00 kW');
    expect(dcSummaryHtml).not.toContain('5.76 kW');
    expect(dcSummaryHtml).not.toContain('8.16 kW');

    const plan = computeFloorPlan(layout);
    const rowSvg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout,
          row: layout.colos[0]!.rows[0]!,
          rect: plan.rects.get(layout.colos[0]!.rows[0]!.id)!,
          powerW: dcMetrics.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(rowSvg).toContain('>4.48 kW<');
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain('Power 4.48 kW typ / 6.88 kW max');
  });

  it('conserves partial runs, mixed port-bound + Port: any runs, and reserves cross-rack-marked ports for DC Layout cross-rack deduction', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      variants: [acmeAecSku],
    });

    const makeTwoSwitchDesign = (cables: CableRun[], crossPorts: number[] = []): RackDesign => {
      let d = newDesign('d-mix', 'Mixed Cabling Rack', 'network-48ru-600', 'MIX');
      d.placements.push(
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
        {
          ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      );
      d.bomItems = { 'aec-800g': acmeAecSku.id };
      if (crossPorts.length > 0) {
        d = {
          ...d,
          crossRack: toggleCrossRack(
            d,
            crossPorts.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
            lib,
          ).crossRack,
        };
      }
      return { ...d, cables };
    };

    // 1. Partial Quantity = 20 Port: any run -> 44 unwired ends per switch (88 total, 880 W) + 20 in-rack cables (400 W) = 1280 W
    const partial = makeTwoSwitchDesign([
      {
        id: 'c-20',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'sw2', portRef: '' }],
        route: 'left',
        quantity: 20,
      },
    ]);
    expect(computeRackMetrics(lib, partial).typicalW).toBe(4480);
    const partialBom = buildRackBom(lib, partial);
    expect(partialBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 88, unitW: 10 });
    expect(partialBom.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 20, unitW: 20 });

    // 2. Mixed 2 bound runs (`osfp/1`, `osfp/2`) + Quantity = 62 Port: any run -> skips occupied `osfp/1..2` and wires `osfp/3..64` (0 unwired!)
    const mixed = makeTwoSwitchDesign([
      {
        id: 'b1',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
        to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'b2',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
        to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'u62',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'sw2', portRef: '' }],
        route: 'left',
        quantity: 62,
      },
    ]);
    expect(computeRackMetrics(lib, mixed).typicalW).toBe(4480);
    const mixedBom = buildRackBom(lib, mixed);
    expect(mixedBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    expect(mixedBom.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 64, unitW: 20 });

    // 3. Cross-rack reservation: `SW1 osfp/1..16` (the FIRST 16 ports!) are marked `crossRack`, and `SW1 <-> SW2` has Quantity = 48 `Port: any`
    const crossIndices = Array.from({ length: 16 }, (_, i) => i + 1);
    const withCross = makeTwoSwitchDesign(
      [
        {
          id: 'u48',
          mediaId: 'aec-800g',
          itemId: acmeAecSku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 48,
        },
      ],
      crossIndices,
    );
    // `Port: any` allocates onto non-cross-rack `osfp/17..64` on SW1 so `osfp/1..16` stay unwired in-rack!
    const sw1Wired = compatibleWiredLegsByPort(lib, withCross, 'sw1');
    for (let i = 1; i <= 16; i++) {
      expect(sw1Wired.get(`osfp/${i}`) ?? 0).toBe(0);
      expect(unwiredPortCableLegs(lib, withCross, 'sw1', `osfp/${i}`)?.unwiredPlugs).toBe(1);
    }
    for (let i = 17; i <= 64; i++) {
      expect(sw1Wired.get(`osfp/${i}`)).toBe(1);
    }

    // Place 2 racks of `withCross` in DC Layout and wire all 16 cross-rack ports (`osfp/1..16`) between R1 and R2:
    const designs = (id: string) => (id === withCross.id ? withCross : undefined);
    const r1 = addRowAfter(newLayout('hall-cross', 'Hall Cross'));
    let layout = assignTiles(
      lib,
      designs,
      r1.layout,
      [
        { rowId: r1.id, tile: 0 },
        { rowId: r1.id, tile: 1 },
      ],
      withCross.id,
    ).layout;
    const [rackA, rackB] = layout.assignments;
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      crossIndices.map((i) => ({ assignmentId: rackA!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossIndices.map((i) => ({ assignmentId: rackB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aec-800g',
    );
    expect(planned.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: planned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };
    const xLen = crossPairLengths(lib, designs, layout).get(`${rackA!.id}|${rackB!.id}`)!;
    layout = { ...layout, bomItems: { [`aec-800g@${xLen}`]: acmeAecSku.id } };

    // Per rack: SW1 has 48 in-rack + 16 cross-rack = 64 wired (0 unwired); SW2 has 48 in-rack + 16 unwired -> 2 * 16 = 32 unwired across 2 racks!
    const dcBom = buildDcBom(lib, designs, layout);
    const dcGroups = buildDcBomGroups(lib, designs, layout);
    expect(dcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 32, unitW: 10 });
    expect(dcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 96, unitW: 20 });
    expect(dcGroups.dc.crossRack).toHaveLength(1);
    expect(dcGroups.dc.crossRack[0]).toMatchObject({ qty: 16, unitW: 20 });
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeDcMetrics(lib, designs, layout).typicalW);
  });

  it('handles forward and reversed asymmetric breakout AECs (including busbar/cord split), 2xDR4 dual-leg optics, Repeat > 1 stacks, and non-matching Port: any cables', () => {
    const baseTray = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const repeatableTray: DeviceDefinition = {
      ...baseTray,
      id: 'gpu-tray-rep-osfp',
      name: '1RU Liquid-Cooled GPU Compute Tray (Repeatable)',
      repeatable: true,
    };
    const busbarQsfp28Tray: DeviceDefinition = {
      ...baseTray,
      id: 'gpu-tray-4x100g-busbar',
      name: '1RU Busbar Compute Tray (4x100G QSFP28)',
      ports: [
        {
          id: 'qsfp28',
          label: 'QSFP28',
          role: 'data',
          formFactor: 'QSFP28',
          count: 32,
          speedGbps: 100,
          lanes: 4,
          face: 'front',
          rows: 2,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [repeatableTray, busbarQsfp28Tray],
      cableMedia: [breakoutAec4x100],
      variants: [acmeAecSku],
    });

    // 1. Asymmetric `1 -> 4` breakout AEC (`400G QSFP-DD -> 4x100G QSFP28`, 10 W/end) in BOTH forward and reversed `Port: any` orientations:
    const makeBreakoutRack = (reversed: boolean): RackDesign => {
      const d = newDesign('d-brk', 'Breakout Rack', 'network-48ru-600');
      d.placements.push(
        {
          ...newPlacement('gpu1', busbarQsfp28Tray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: Object.fromEntries(
            Array.from({ length: 8 }, (_, i) => [
              `qsfpdd/${i + 1}`,
              { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
            ]),
          ),
        },
      );
      d.cables.push({
        id: 'c-brk-8',
        mediaId: breakoutAec4x100.id,
        from: [{ placementId: reversed ? 'gpu1' : 'sw1', portRef: '' }],
        to: [{ placementId: reversed ? 'sw1' : 'gpu1', portRef: '' }],
        route: 'left',
        quantity: 8,
      });
      return d;
    };

    for (const reversed of [false, true]) {
      const brk = makeBreakoutRack(reversed);
      expect(cableRunEndOrientation(lib, brk, brk.cables[0]!)).toEqual(
        reversed ? { fromSide: 'b', toSide: 'a' } : { fromSide: 'a', toSide: 'b' },
      );
      const brkBom = buildRackBom(lib, brk);
      expect(brkBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)).toBeUndefined();
      expect(brkBom.find((l) => l.itemTypeId === breakoutAec4x100.id)).toMatchObject({ qty: 8, unitW: 50 });
      const brkTree = buildRackBomTree(lib, brk)!;
      expect(brkTree.children.find((n) => n.key === 'port-cables')).toBeUndefined();
      expect(treeLines(brkTree).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeRackMetrics(lib, brk).typicalW);

      const brkM = computeRackMetrics(lib, brk);
      const sw400 = lib.devices.get('switch-32x400g-qsfpdd')!;
      // 8 breakout cables: 32 plugs on busbar GPU1 (320 W) + 8 plugs on AC-cord SW1 (80 W) = 400 W total
      expect(brkM.busbarTypicalW).toBe(busbarQsfp28Tray.power.typicalW + 320);
      expect(brkM.cordTypicalW).toBe(sw400.power.typicalW + 80);
      expect(brkM.typicalW).toBe(busbarQsfp28Tray.power.typicalW + sw400.power.typicalW + 400);
    }

    // 2. Multi-leg `2xDR4` optics (`2x MPO-12` legs per OSFP port = 128 legs on 64 ports) with Quantity = 128 `Port: any` `mpo12-smf` run:
    const dualLegRack = newDesign('d-2xdr4', '2xDR4 Rack', 'network-48ru-600');
    dualLegRack.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4', cableId: 'mpo12-smf' } },
      },
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
    );
    dualLegRack.cables.push({
      id: 'c-128-mpo12',
      mediaId: 'mpo12-smf',
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'pp1', portRef: '' }],
      route: 'left',
      quantity: 128,
    });
    const dualLegBom = buildRackBom(lib, dualLegRack);
    expect(dualLegBom.find((l) => l.key === 'portcable:mpo12-smf')).toBeUndefined();
    expect(dualLegBom.find((l) => l.itemTypeId === 'mpo12-smf')).toMatchObject({ qty: 128 });

    // 3. Repeatable `Repeat = 8` GPU stack (`8 × 4 = 32` OSFP ports) cabled via Quantity = 32 `Port: any` run to `SW1`:
    const repRack = newDesign('d-rep', 'Repeatable GPU Rack', 'network-48ru-600');
    repRack.placements.push(
      {
        ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        repeat: 8,
        groupSettings: { be: { reach: 'AEC', cableId: 'aec-800g' } },
      },
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
    );
    repRack.bomItems = { 'aec-800g': acmeAecSku.id };
    repRack.cables.push({
      id: 'c-rep-32',
      mediaId: 'aec-800g',
      itemId: acmeAecSku.id,
      from: [{ placementId: 'srv1', portRef: '' }],
      to: [{ placementId: 'sw1', portRef: '' }],
      route: 'left',
      quantity: 32,
    });
    // 0 unwired on SRV1..8 (all 32 wired), 32 unwired left on SW1 (`64 - 32 = 32`), plus 32 in-rack assemblies
    const repBom = buildRackBom(lib, repRack);
    expect(repBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 32, unitW: 10 });
    expect(repBom.find((l) => l.key.startsWith('cable:aec-800g@'))).toMatchObject({ qty: 32, unitW: 20 });
    const repM = computeRackMetrics(lib, repRack);
    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    expect(repM.typicalW).toBe(8 * repeatableTray.power.typicalW + swDef.power.typicalW + 32 * 10 + 32 * 20);

    // 4. Non-interfering `Port: any` power cords (`power-c19-c20`), RJ45 (`cat6a`), and mismatched media (`aec-800g` on DR8) never deduct unrelated port-attached cables:
    const nonInterfering = newDesign('d-non', 'Non-Interfering Rack', 'network-48ru-600');
    nonInterfering.placements.push(
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('mgmt1', 'switch-48x1g-mgmt', 'MGMT1', { kind: 'rack', position: 42, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
    );
    nonInterfering.cables.push(
      {
        id: 'pwr',
        mediaId: 'power-c19-c20',
        from: [{ placementId: 'pdu1', portRef: '' }],
        to: [{ placementId: 'sw1', portRef: '' }],
        route: 'left',
        quantity: 2,
      },
      {
        id: 'rj45',
        mediaId: 'cat6a',
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'mgmt1', portRef: '' }],
        route: 'right',
        quantity: 1,
      },
    );
    const nonBom = buildRackBom(lib, nonInterfering);
    expect(nonBom.find((l) => l.key === 'portcable:aec-800g')?.qty).toBe(64);

    const dr8Mismatch = newDesign('d-dr8', 'DR8 Mismatch Rack', 'network-48ru-600');
    dr8Mismatch.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } },
      },
      {
        ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } },
      },
    );
    dr8Mismatch.cables.push({
      id: 'aec-on-dr8',
      mediaId: 'aec-800g',
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      quantity: 64,
    });
    const dr8Bom = buildRackBom(lib, dr8Mismatch);
    expect(dr8Bom.find((l) => l.key === 'portcable:mpo16-smf')?.qty).toBe(128);
    expect(dr8Bom.some((l) => l.itemTypeId === 'aec-800g')).toBe(false);
    expect(designIssues(lib, dr8Mismatch).cables.get('aec-on-dr8')).toEqual([
      'A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);
  });
});
