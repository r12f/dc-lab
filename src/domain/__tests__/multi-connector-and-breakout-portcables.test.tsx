import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { CableMedia } from '../optics/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import { planCable } from '../design/cable-assign';
import { computeRackMetrics } from '../design/metrics';
import type { RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newColo, newLayout, withColo } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';

function assertBomTreeParity(lib: Library, design: RackDesign): void {
  const flat = buildRackBom(lib, design);
  const tree = buildRackBomTree(lib, design)!;
  const lines = treeLines(tree);
  const metrics = computeRackMetrics(lib, design);

  for (const kind of ['rack', 'device', 'optic', 'cable'] as const) {
    const flatQty = flat.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    const treeQty = lines.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    expect(treeQty, `qty parity for kind=${kind}`).toBe(flatQty);
  }

  const flatW = flat.reduce((s, x) => s + lineTotalW(x), 0);
  const treeW = lines.reduce((s, x) => s + lineTotalW(x), 0);
  expect(treeW).toBe(flatW);
  expect(treeW).toBe(metrics.typicalW);
}

describe('Multi-connector and breakout port-attached fiber/copper cable BOMs across Rack Designer and DC Layout', () => {
  it('bills Qty 1 for an 18x MMC-16F trunk and consolidates paired 1x MPO-12F -> 4x LC breakout ends to Qty 8 in Rack Designer and DC Layout', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const por = newDesign('por', 'Pod Optical Rack', 'network-42ru-600', 'POR');
    por.placements.push(
      {
        ...newPlacement('pp1', 'fiber-housing-2ru-288xmmc16', 'PP1', { kind: 'rack', position: 41, face: 'front' }),
        groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } },
      },
      {
        ...newPlacement('tg1', 'tester-8x800g-osfp', 'TG1', { kind: 'rack', position: 39, face: 'front' }),
        groupSettings: {
          osfp: {
            mode: '4x200G',
            reach: 'DR4',
            opticId: 'osfp-800g-dr4-ihs',
            cableId: 'mpo12-4xlc-smf-breakout',
          },
        },
      },
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 37, face: 'front' }),
        groupSettings: {
          qsfpdd: {
            mode: '1x200G',
            reach: 'FR4',
            opticId: 'qsfp56-200g-fr4',
            cableId: 'mpo12-4xlc-smf-breakout',
          },
        },
      },
    );

    assertBomTreeParity(lib, por);

    const flat = buildRackBom(lib, por);
    expect(flat.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(flat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);

    const tree = buildRackBomTree(lib, por)!;
    const portCablesGroup = tree.children.find((n) => n.key === 'port-cables');
    expect(portCablesGroup?.label).toBe('Port-attached cables');
    expect(portCablesGroup?.children.map((c) => [c.line?.itemTypeId, c.line?.qty])).toEqual([
      ['mpo12-4xlc-smf-breakout', 8],
    ]);

    expect(bomTreeToCsv(tree).split('\n')).toEqual([
      'Level,Item,Category,Vendor / Model (PN),Qty,SI may adjust,Unit W,Total W,Notes',
      '0,Pod Optical Rack,,,,,,,',
      '1,Network Rack 42RU,Network rack,Generic Network Rack 42RU,1,,0,0,',
      '2,2RU 288x MMC-16 Fiber Housing (48x 6P),Patch / Fiber Housing,Generic 2RU 288x MMC-16 Fiber Housing (48x 6P),1,,0,0,PP1',
      '3,"18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)",Cable,"Generic 18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)",1,,0,0,port-attached',
      '2,32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,1,,0,0,SW1',
      '3,200G QSFP56 FR4,Optic,Generic 200G QSFP56 FR4,32,,0,0,',
      '2,8x800G OSFP Traffic Generator,Tester,Generic 8x800G OSFP Traffic Generator,1,,0,0,TG1',
      '3,800G OSFP DR4+ IHS,Optic,Generic 800G OSFP DR4+ IHS,8,,0,0,',
      '1,PDU bay L,,,,,,,',
      '1,PDU bay R,,,,,,,',
      '1,Port-attached cables,,,,,,,',
      '2,"MPO-12F to 4x LC SMF breakout (8F, Type B)",Cable,"Generic MPO-12F to 4x LC SMF breakout (8F, Type B)",8,,0,0,port-attached',
    ]);

    const rackHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={por} />);
    expect(rackHtml).toContain('Port-attached cables');
    expect(rackHtml).toContain('MPO-12F to 4x LC SMF breakout (8F, Type B)');

    // When TG1 has no cable set, SW1 alone still bills ceil(32 / 4) = 8 breakout cables at Level 3 under SW1
    const swOnlyRack: RackDesign = {
      ...por,
      placements: por.placements.map((p) =>
        p.id === 'tg1'
          ? { ...p, groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } } }
          : p,
      ),
    };
    assertBomTreeParity(lib, swOnlyRack);
    const swOnlyTree = buildRackBomTree(lib, swOnlyRack)!;
    expect(swOnlyTree.children.find((n) => n.key === 'port-cables')).toBeUndefined();
    const swNode = swOnlyTree.children[0]!.children.find((n) => n.line?.itemTypeId === 'switch-32x400g-qsfpdd')!;
    expect(swNode.children.find((c) => c.line?.itemTypeId === 'mpo12-4xlc-smf-breakout')?.line?.qty).toBe(8);

    // DC Layout (`layout.right.bom-metrics`) with Pod Optical Rack assigned
    const designs = (id: string) => (id === por.id ? por : undefined);
    const r1 = addRowAfter(newLayout('hall-por', 'New DC layout'));
    const layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], por.id).layout;
    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(dcBom.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);
    expect(bomToCsv(dcBom)).toContain(
      '"18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)",Cable,"Generic 18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)",1,,0,0,port-attached',
    );
    expect(bomToCsv(dcBom)).toContain(
      '"MPO-12F to 4x LC SMF breakout (8F, Type B)",Cable,"Generic MPO-12F to 4x LC SMF breakout (8F, Type B)",8,,0,0,port-attached',
    );

    const dcHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcHtml).toContain('18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)');
    expect(dcHtml).toContain('MPO-12F to 4x LC SMF breakout (8F, Type B)');
  });

  it('deducts in-rack and cross-rack wired legs on their matched cable end before rounding across racks', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    // 1. In-rack wiring of 1 breakout assembly reduces unwired Port-attached cables from 8 -> 7 (7 + 1 = 8 total)
    const inRack = newDesign('in-rack-por', 'In-Rack Breakout', 'network-42ru-600', 'IRB');
    inRack.placements.push(
      {
        ...newPlacement('tg1', 'tester-8x800g-osfp', 'TG1', { kind: 'rack', position: 39, face: 'front' }),
        groupSettings: {
          osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' },
        },
      },
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 37, face: 'front' }),
        groupSettings: {
          qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' },
        },
      },
    );
    const plannedInRack = planCable(
      lib,
      inRack,
      [{ placementId: 'tg1', portRef: 'osfp/1' }],
      [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i}` })),
      'mpo12-4xlc-smf-breakout',
      'left',
    );
    expect(plannedInRack.error).toBeUndefined();
    inRack.cables.push({ id: 'r1', ...plannedInRack.runs[0]! });

    assertBomTreeParity(lib, inRack);
    const inRackFlat = buildRackBom(lib, inRack);
    expect(inRackFlat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(inRackFlat.find((l) => l.key.startsWith('cable:mpo12-4xlc-smf-breakout@'))?.qty).toBe(1);

    // 2. Cross-rack wiring across TG Rack (8x MPO-12) and two partial SW Racks (16x LC each = 32x LC total):
    //    Before cross-rack wiring: max(8 / 1, 32 / 4) = 8 cables.
    //    After wiring 1 breakout assembly (1x MPO-12 <-> 4x LC, tested in reverse B->A selection order too):
    //    unwired = max(7 / 1, 28 / 4) = 7 cables + 1 cross-rack cable = 8 cables total (never 35 + 1 = 36).
    const tgRack = newDesign('tg-rack', 'TG Rack', 'network-42ru-600', 'TGR');
    tgRack.placements.push({
      ...newPlacement('tg1', 'tester-8x800g-osfp', 'TG1', { kind: 'rack', position: 39, face: 'front' }),
      groupSettings: {
        osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' },
      },
    });
    tgRack.crossRack = toggleCrossRack(
      tgRack,
      Array.from({ length: 8 }, (_, i) => ({ placementId: 'tg1', portRef: `osfp/${i + 1}` })),
      lib,
    ).crossRack;

    const swHalfRack = newDesign('sw-half', 'SW Half Rack', 'network-42ru-600', 'SWH');
    const first18Lc = Object.fromEntries(
      Array.from({ length: 18 }, (_, i) => [
        `qsfpdd/${i + 1}`,
        { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' },
      ]),
    );
    swHalfRack.placements.push({
      ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 37, face: 'front' }),
      portSettings: first18Lc,
    });
    swHalfRack.crossRack = toggleCrossRack(
      swHalfRack,
      Array.from({ length: 18 }, (_, i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      lib,
    ).crossRack;

    // Single swHalfRack has 18 LC ports -> ceil(18 / 4) = 5 cables; two swHalfRacks = 36 LC ports -> ceil(36 / 4) = 9 (not 5 + 5 = 10)
    expect(buildRackBom(lib, swHalfRack).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(5);

    const designs = (id: string) => (id === tgRack.id ? tgRack : id === swHalfRack.id ? swHalfRack : undefined);
    const r = addRowAfter(newLayout('hall-x', 'Optical Hall'));
    let layout: DcLayout = withColo(r.layout, {
      rows: r.layout.colos[0]!.rows.map((row) => ({ ...row, tileCount: 3 })),
    });
    layout = assignTiles(lib, designs, layout, [{ rowId: r.id, tile: 0 }], tgRack.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: r.id, tile: 1 },
        { rowId: r.id, tile: 2 },
      ],
      swHalfRack.id,
    ).layout;

    const [aTg, aSw1] = layout.assignments;
    expect(buildDcBom(lib, designs, layout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    // Wire 2 cross-rack breakout cables in B->A order (8x LC on aSw1 <-> 2x MPO-12 on aTg):
    // Remaining unwired: aPlugs = 8 - 2 = 6, bPlugs = 36 - 8 = 28 -> max(6 / 1, 28 / 4) = 7 unwired + 2 cross-rack = 9 total!
    const plannedCross = planCrossCables(
      lib,
      designs,
      layout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: aSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [
        { assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/1' },
        { assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/2' },
      ],
      'mpo12-4xlc-smf-breakout',
    );
    expect(plannedCross.error).toBeUndefined();
    expect(plannedCross.cables).toHaveLength(2);

    const wiredLayout: DcLayout = {
      ...layout,
      crossCables: plannedCross.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };
    expect(computeDcMetrics(lib, designs, wiredLayout).warnings).toEqual([]);
    const wiredGroups = buildDcBomGroups(lib, designs, wiredLayout);
    expect(wiredGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);

    // 3. Multi-colo DC Layout (`dc-lab/layout@2`): TG Rack in C01 and two SW Half Racks in C02 pair across colos
    //    and deduct cross-colo breakout cables on their matched side before rounding.
    const baseMulti = newLayout('multi-colo-por', 'Multi-Colo Optical DC');
    const twoColo: DcLayout = { ...baseMulti, colos: [...baseMulti.colos, newColo('colo-2', 'C02', 25000, 0)] };
    const rc1 = addRowAfter(twoColo, undefined, 'colo-1');
    const rc2 = addRowAfter(rc1.layout, undefined, 'colo-2');
    let multiLayout = assignTiles(lib, designs, rc2.layout, [{ rowId: rc1.id, tile: 0 }], tgRack.id).layout;
    multiLayout = assignTiles(
      lib,
      designs,
      multiLayout,
      [
        { rowId: rc2.id, tile: 0 },
        { rowId: rc2.id, tile: 1 },
      ],
      swHalfRack.id,
    ).layout;

    const [mcTg, mcSw1] = multiLayout.assignments;
    expect(buildDcBom(lib, designs, multiLayout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    const plannedCrossColo = planCrossCables(
      lib,
      designs,
      multiLayout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: mcSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [
        { assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/1' },
        { assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/2' },
      ],
      'mpo12-4xlc-smf-breakout',
    );
    expect(plannedCrossColo.error).toBeUndefined();
    expect(plannedCrossColo.cables).toHaveLength(2);

    const wiredMultiLayout: DcLayout = {
      ...multiLayout,
      crossCables: plannedCrossColo.cables.map((c, idx) => ({ id: `xcc-${idx + 1}`, ...c })),
    };
    expect(computeDcMetrics(lib, designs, wiredMultiLayout).warnings).toEqual([]);
    const wiredMultiGroups = buildDcBomGroups(lib, designs, wiredMultiLayout);
    expect(wiredMultiGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredMultiGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);
  });

  it('divides and pairs trunks, shuffles, Y-cables, multimode breakouts, and copper octal cables across fiber-sm, fiber-mm, and other media', () => {
    const mmfBreakout4xLc: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mpo12-4xlc-mmf-breakout',
      name: 'MPO-12F to 4x LC MMF (OM4) breakout (8F, Type B)',
      type: 'fiber-mm',
      fiberCount: 8,
      mapping: 'straight',
      polarity: 'B',
      color: '#22d3ee',
      ends: {
        a: { count: 1, connector: 'MPO-12', fibers: 8, gender: 'female' },
        b: { count: 4, connector: 'LC', fibers: 2 },
      },
    };

    const customAsyncMux: DeviceDefinition = {
      id: 'async-mux-6x68pin',
      name: '6x 68-pin Serial Patch Panel',
      category: 'patch-panel',
      height: { units: 1, system: 'RU' },
      depthMm: 250,
      weightKg: 2,
      power: { typicalW: 0, maxW: 0 },
      ports: [
        {
          id: 'p68',
          label: '68-pin',
          role: 'data',
          formFactor: 'RJ45',
          count: 16,
          speedGbps: 0,
          lanes: 1,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
      defaultProfileId: 'default',
    };

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      cableMedia: [mmfBreakout4xLc],
      devices: [customAsyncMux],
    });

    // 1. Trunks & symmetric shuffles:
    //    - 9x MMC-16F trunk (`mmc16-144f-trunk-smf`) on 18 rear MMC-16F ports -> Qty 2
    //    - 20x MPO-8M trunk (`mpo8-160f-trunk-smf`) on 36 rear MPO-8M ports -> ceil(36 / 20) = Qty 2
    //    - 4x MPO-8F shuffle (`mpo8-4x4-shuffle-smf`) on 32 DR4 ports -> 32 / 4 = Qty 8
    const trunkShuffleRack = newDesign('ts-rack', 'Trunk & Shuffle Rack', 'network-42ru-600');
    trunkShuffleRack.placements.push(
      {
        ...newPlacement('pp-mmc', 'fiber-housing-2ru-288xmmc16', 'PP1', { kind: 'rack', position: 41, face: 'front' }),
        groupSettings: {
          rt1: { cableId: 'mmc16-144f-trunk-smf' },
          rt2: { cableId: 'mmc16-mpo8-160f-trunk-smf' }, // 18x MMC-16F -> ceil(18 / 10) = 2 paired below
          ft1: { cableId: 'mmc16-2xmpo8-y-smf' }, // 18x MMC-16M -> 18 Side-A plugs paired below
          ft2: { cableId: 'mmc16-to-mpo8-smf' }, // 18x MMC-16M -> 18 Side-A plugs paired below
        },
      },
      {
        ...newPlacement('pp-mpo', 'fiber-housing-2ru-144xmpo8', 'PP2', { kind: 'rack', position: 39, face: 'front' }),
        groupSettings: {
          rc1: { cableId: 'mpo8-160f-trunk-smf' }, // 36x MPO-8M -> ceil(36 / 20) = 2
          fc1: { cableId: 'mmc16-mpo8-160f-trunk-smf' }, // 36x MPO-8F -> max(18 / 10, 36 / 20) = ceil(1.8) = 2
          fc2: { cableId: 'mmc16-2xmpo8-y-smf' }, // 36x MPO-8F -> max(18 / 1, 36 / 2) = 18 Y-cables
        },
      },
      {
        ...newPlacement('sw-dr4', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 37, face: 'front' }),
        groupSettings: { qsfpdd: { reach: 'DR4', cableId: 'mpo8-4x4-shuffle-smf' } },
        portSettings: Object.fromEntries(
          Array.from({ length: 18 }, (_, i) => [`qsfpdd/${i + 1}`, { reach: 'DR4', cableId: 'mmc16-to-mpo8-smf' }]),
        ), // 18x DR4 (mmc16-to-mpo8-smf) + 14x DR4 (mpo8-4x4-shuffle-smf -> ceil(14 / 4) = 4)
      },
    );

    assertBomTreeParity(lib, trunkShuffleRack);
    const tsBom = buildRackBom(lib, trunkShuffleRack);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-144f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-2xmpo8-y-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-to-mpo8-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-4x4-shuffle-smf')?.qty).toBe(4);

    // 2. Asymmetric 4x2 shuffle (`mpo8-4x2-shuffle-smf`), MMF breakout (`fiber-mm`), and octal copper (`other`):
    const mixedMediaRack = newDesign('mm-rack', 'Mixed Media Rack', 'network-42ru-600');
    mixedMediaRack.placements.push(
      {
        // 8x OSFP running 4x200G on 2xDR4+ IHS -> 16 MPO-12 legs at 2 links/leg -> Side B (count = 2) -> 16 / 2 = 8 shuffles
        ...newPlacement('sw-spine', 'tester-8x800g-osfp', 'TG1', { kind: 'rack', position: 41, face: 'front' }),
        groupSettings: { osfp: { mode: '4x200G', reach: '2xDR4', cableId: 'mpo8-4x2-shuffle-smf' } },
      },
      {
        // 32x QSFP-DD running 1x200G on 200G DR4 -> 32 MPO-12 legs at 1 link/leg -> Side A (count = 4) -> 32 / 4 = 8 shuffles
        ...newPlacement('sw-leaf', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 39, face: 'front' }),
        groupSettings: { qsfpdd: { mode: '1x200G', reach: 'DR4', cableId: 'mpo8-4x2-shuffle-smf' } },
      },
      {
        // 8x QSFP-DD running 4x100G SR4 (MPO-12 MMF) + 32x SFP+ running 1x10G SR (LC MMF) -> max(8 / 1, 32 / 4) = 8 MMF breakouts
        ...newPlacement('sw-mmf-a', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 37, face: 'front' }),
        portSettings: Object.fromEntries(
          Array.from({ length: 8 }, (_, i) => [
            `qsfpdd/${i + 1}`,
            { mode: '4x100G', reach: 'SR4', cableId: mmfBreakout4xLc.id },
          ]),
        ),
      },
      {
        ...newPlacement('sw-mmf-b', 'switch-48x25g-8x100g', 'SW3', { kind: 'rack', position: 35, face: 'front' }),
        portSettings: Object.fromEntries(
          Array.from({ length: 32 }, (_, i) => [
            `sfp28/${i + 1}`,
            { mode: '1x10G', reach: 'SR', cableId: mmfBreakout4xLc.id },
          ]),
        ),
      },
      {
        // 48x RJ45 on switch-48x1g-mgmt + 16x RJ45 on customAsyncMux = 64 RJ45 plugs -> 64 / 8 = 8 octal cables (pooled across 2 device lines)
        ...newPlacement('sw-mgmt', 'switch-48x1g-mgmt', 'MGMT1', { kind: 'rack', position: 33, face: 'front' }),
        groupSettings: { rj45: { cableId: 'async-octal-68pin-8xrj45' } },
      },
      {
        ...newPlacement('mux1', customAsyncMux.id, 'MUX1', { kind: 'rack', position: 31, face: 'front' }),
        groupSettings: { p68: { cableId: 'async-octal-68pin-8xrj45' } },
      },
    );

    assertBomTreeParity(lib, mixedMediaRack);
    const mmBom = buildRackBom(lib, mixedMediaRack);
    expect(mmBom.find((l) => l.key === 'portcable:mpo8-4x2-shuffle-smf')?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === `portcable:${mmfBreakout4xLc.id}`)?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === 'portcable:async-octal-68pin-8xrj45')?.qty).toBe(8);
  });
});
