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
import { cableRunEndOrientation, compatibleWiredLegsByPort, isCompatibleCableRun } from '../design/cabling';
import { cableIssues } from '../design/connectors';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues, rackDesignCableWarnings } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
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
import { CablesPanel } from '../../features/designer/cables-panel';
import { CableEditor } from '../../features/designer/cable-editor';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';

const acmeAec800Sku: ItemVariant = {
  id: 'acme-sku-aec800-10w',
  name: 'Acme SKU-AEC800-10W',
  target: 'cable',
  itemId: 'aec-800g',
  vendor: 'Acme',
  model: 'SKU-AEC800-10W',
  specs: { typicalW: 10 },
  properties: {},
};

const acmeAec1600Sku: ItemVariant = {
  id: 'acme-sku-aec1600-15w',
  name: 'Acme SKU-AEC1600-15W',
  target: 'cable',
  itemId: 'aec-1600g',
  vendor: 'Acme',
  model: 'SKU-AEC1600-15W',
  specs: { typicalW: 15 },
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

const noopEditor = {} as DesignEditor;

describe('Port: any (`portRef === ""`) compatibility and available non-cross-rack port capacity validation', () => {
  it('Scenario A: warns and excludes incompatible Port: any runs (optical DR8 vs AEC, 1.6T speed mismatch, SMF vs MMF) from designer.right.cables, designer.right.bom-metrics, and layout.right.bom-metrics', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      variants: [acmeAec800Sku, acmeAec1600Sku],
    });

    const run64Aec: CableRun = {
      id: 'c-aec-64',
      mediaId: 'aec-800g',
      itemId: acmeAec800Sku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      lengthM: 1,
      quantity: 64,
    };

    const dr8Design: RackDesign = {
      ...newDesign('switch-rack', 'Switch Rack', 'network-48ru-600', 'SWR'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8', opticId: 'osfp-800g-dr8-ihs', cableId: 'mpo16-smf' } },
        },
        {
          ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8', opticId: 'osfp-800g-dr8-ihs', cableId: 'mpo16-smf' } },
        },
      ],
      cables: [run64Aec],
    };

    // 1. Compatibility & warnings in `designer.right.cables` and `designer.right.bom-metrics`:
    expect(isCompatibleCableRun(lib, dr8Design, run64Aec)).toBe(false);
    expect(cableIssues(lib, dr8Design, run64Aec)).toEqual([
      'A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);
    expect(designIssues(lib, dr8Design).count).toBe(2);
    expect(rackDesignCableWarnings(lib, dr8Design)).toEqual([
      'SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'SW1 → SW2: B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);

    const cablesPanelHtml = renderToStaticMarkup(
      <CablesPanel lib={lib} design={dr8Design} editor={noopEditor} selectedId={run64Aec.id} onSelect={() => {}} />,
    );
    expect(cablesPanelHtml).toContain('SW1 → SW2 · left · ×64 ⚠');
    expect(cablesPanelHtml).toContain('A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)');
    expect(cablesPanelHtml).toContain('B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)');

    const cableEditorHtml = renderToStaticMarkup(
      <CableEditor lib={lib} design={dr8Design} editor={noopEditor} c={run64Aec} />,
    );
    expect(cableEditorHtml).toContain('class="warn">A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)<');

    // 2. Rack power & BOM exclude the 64 × 20 W = 1.28 kW active AEC cables:
    const rackMetrics = computeRackMetrics(lib, dr8Design);
    expect(rackMetrics.typicalW).toBe(3200);
    expect(rackMetrics.maxW).toBe(5600);

    const flatBom = buildRackBom(lib, dr8Design);
    expect(flatBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')).toMatchObject({ qty: 128 });
    expect(flatBom.find((l) => l.key === 'portcable:mpo16-smf')).toMatchObject({ qty: 128 });
    expect(flatBom.some((l) => l.itemTypeId === 'aec-800g')).toBe(false);
    expect(flatBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(3200);

    const treeBom = buildRackBomTree(lib, dr8Design)!;
    expect(treeBom.children.find((n) => n.key === 'cables')).toBeUndefined();
    expect(treeLines(treeBom).some((l) => l.itemTypeId === 'aec-800g')).toBe(false);
    const rackCsv = bomTreeToCsv(treeBom);
    expect(rackCsv).not.toContain('800G OSFP AEC');
    expect(rackCsv).not.toContain('SKU-AEC800-10W');

    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={dr8Design} />);
    expect(rackSummaryHtml).toContain('3.20 kW');
    expect(rackSummaryHtml).toContain('5.60 kW');
    expect(rackSummaryHtml).not.toContain('4.48 kW');
    expect(rackSummaryHtml).not.toContain('6.88 kW');
    expect(rackSummaryHtml).toContain('SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)');

    // 3. DC Layout (`layout.right.bom-metrics`) surfaces the rack warnings and excludes the incompatible run:
    const designs = (id: string) => (id === dr8Design.id ? dr8Design : undefined);
    const r1 = addRowAfter(newLayout('hall-a', 'Hall A'));
    const layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id!, tile: 0 }], dr8Design.id).layout;

    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.typicalW).toBe(3200);
    expect(dcMetrics.maxW).toBe(5600);
    expect(dcMetrics.rows[0]?.typicalW).toBe(3200);
    expect(dcMetrics.rows[0]?.hasProblem).toBe(true);
    expect(dcMetrics.warnings).toEqual([
      'C01-Row1-01: SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'C01-Row1-01: SW1 → SW2: B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);

    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.some((l) => l.itemTypeId === 'aec-800g')).toBe(false);
    expect(buildDcBomGroups(lib, designs, layout).inRack.some((l) => l.itemTypeId === 'aec-800g')).toBe(false);
    expect(bomToCsv(dcBom)).not.toContain('SKU-AEC800-10W');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcSummaryHtml).toContain('3.20 kW');
    expect(dcSummaryHtml).toContain('5.60 kW');
    expect(dcSummaryHtml).toContain('C01-Row1-01: SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)');
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(
      '⚠ SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    );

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
    expect(rowSvg).toContain('>3.20 kW<');
    expect(rowSvg).toContain('>!<');

    // 4. Speed mismatch (`1.6T OSFP AEC` on empty-cage `800G` OSFP switches) & fiber-mode mismatch (`mpo16-mmf` on SMF `DR8`):
    const speedMismatch: RackDesign = {
      ...newDesign('speed-rack', 'Speed Mismatch Rack', 'network-48ru-600'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-1600g',
          mediaId: 'aec-1600g',
          itemId: acmeAec1600Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 16,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, speedMismatch, speedMismatch.cables[0]!)).toBe(false);
    expect(cableIssues(lib, speedMismatch, speedMismatch.cables[0]!)).toEqual([
      'A SW1 has no compatible ports for 1.6T OSFP AEC (1.6T OSFP)',
      'B SW2 has no compatible ports for 1.6T OSFP AEC (1.6T OSFP)',
    ]);
    expect(computeRackMetrics(lib, speedMismatch).typicalW).toBe(3200);
    expect(buildRackBom(lib, speedMismatch).some((l) => l.kind === 'cable')).toBe(false);

    const mmfOnDr8: RackDesign = {
      ...dr8Design,
      cables: [
        {
          id: 'c-mmf',
          mediaId: 'mpo16-mmf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 8,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, mmfOnDr8, mmfOnDr8.cables[0]!)).toBe(false);
    expect(cableIssues(lib, mmfOnDr8, mmfOnDr8.cables[0]!)).toEqual([
      'A SW1 has no compatible ports for MPO-16F to MPO-16F MMF (OM4) patch (16F, Type B) (MPO-16F MMF)',
      'B SW2 has no compatible ports for MPO-16F to MPO-16F MMF (OM4) patch (16F, Type B) (MPO-16F MMF)',
    ]);
  });

  it('Scenario B: warns when Port: any Quantity exceeds non-cross-rack compatible port capacity and prevents double-billing alongside port-attached and cross-rack cables', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      variants: [acmeAec800Sku],
    });

    const crossIndices = Array.from({ length: 32 }, (_, i) => i + 1);
    const baseTwoSwitches = newDesign('aec-rack', 'AEC Switch Rack', 'network-48ru-600', 'AEC');
    baseTwoSwitches.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
      {
        ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      },
    );
    baseTwoSwitches.bomItems = { 'aec-800g': acmeAec800Sku.id };
    const crossMarks = toggleCrossRack(
      baseTwoSwitches,
      crossIndices.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const run64: CableRun = {
      id: 'c-over-cross',
      mediaId: 'aec-800g',
      itemId: acmeAec800Sku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      lengthM: 1,
      quantity: 64,
    };

    const overCrossDesign: RackDesign = {
      ...baseTwoSwitches,
      crossRack: crossMarks,
      cables: [run64],
    };

    // 1. SW1 has 32 OSFP ports marked cross-rack -> only 32 in-rack OSFP ports available on SW1 for Quantity = 64:
    expect(isCompatibleCableRun(lib, overCrossDesign, run64)).toBe(false);
    expect(cableIssues(lib, overCrossDesign, run64)).toEqual([
      'A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
    ]);
    expect(rackDesignCableWarnings(lib, overCrossDesign)).toEqual([
      'SW1 → SW2: A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
    ]);
    expect(compatibleWiredLegsByPort(lib, overCrossDesign, 'sw1').size).toBe(0);
    expect(compatibleWiredLegsByPort(lib, overCrossDesign, 'sw2').size).toBe(0);

    const cablesPanelHtml = renderToStaticMarkup(
      <CablesPanel lib={lib} design={overCrossDesign} editor={noopEditor} selectedId={run64.id} onSelect={() => {}} />,
    );
    expect(cablesPanelHtml).toContain('SW1 → SW2 · left · ×64 ⚠');
    expect(cablesPanelHtml).toContain(
      'A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
    );

    // Rack metrics & BOM do NOT double-bill 64 run cables on top of port-attached cables (stays 4.48 kW / 6.88 kW, 128 plugs total):
    const overRackMetrics = computeRackMetrics(lib, overCrossDesign);
    expect(overRackMetrics.typicalW).toBe(4480);
    expect(overRackMetrics.maxW).toBe(6880);
    const overRackBom = buildRackBom(lib, overCrossDesign);
    expect(overRackBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 128, unitW: 10 });
    expect(overRackBom.find((l) => l.key.startsWith('cable:aec-800g@'))).toBeUndefined();
    expect(buildRackBomTree(lib, overCrossDesign)!.children.find((n) => n.key === 'cables')).toBeUndefined();

    const overSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={overCrossDesign} />);
    expect(overSummaryHtml).toContain('4.48 kW');
    expect(overSummaryHtml).toContain(
      'SW1 → SW2: A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
    );

    // 2. Place 2 racks in DC Layout and wire the 32 cross-rack ports between Row1-01 and Row1-02:
    //    Total across 4 × 64-port switches = 256 ports -> 192 port-attached plugs + 32 cross-rack cables (64 plugs), 0 over-billed run cables, with warnings!
    const overLookup = (id: string) => (id === overCrossDesign.id ? overCrossDesign : undefined);
    const rowAdded = addRowAfter(newLayout('hall-b', 'Hall B'));
    let layout = assignTiles(
      lib,
      overLookup,
      rowAdded.layout,
      [
        { rowId: rowAdded.id!, tile: 0 },
        { rowId: rowAdded.id!, tile: 1 },
      ],
      overCrossDesign.id,
    ).layout;
    const [rA, rB] = layout.assignments;
    const plannedCross = planCrossCables(
      lib,
      overLookup,
      layout,
      crossIndices.map((i) => ({ assignmentId: rA!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossIndices.map((i) => ({ assignmentId: rB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aec-800g',
    );
    expect(plannedCross.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: plannedCross.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };
    const xLen = crossPairLengths(lib, overLookup, layout).get(`${rA!.id}|${rB!.id}`)!;
    layout = { ...layout, bomItems: { [`aec-800g@${xLen}`]: acmeAec800Sku.id } };

    const overDcMetrics = computeDcMetrics(lib, overLookup, layout);
    expect(overDcMetrics.warnings).toEqual([
      'C01-Row1-01: SW1 → SW2: A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
      'C01-Row1-02: SW1 → SW2: A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 marked cross-rack)',
    ]);
    const overDcGroups = buildDcBomGroups(lib, overLookup, layout);
    expect(overDcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 192, unitW: 10 });
    expect(overDcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@'))).toBeUndefined();
    expect(overDcGroups.dc.crossRack).toMatchObject([{ qty: 32, unitW: 20 }]);
    expect(buildDcBom(lib, overLookup, layout).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(overDcMetrics.typicalW);

    // 3. Reducing Quantity from 64 -> 32 clears all warnings and bills exact port conservation (32 in-rack/rack + 32 cross-rack + 64 unwired SW2 plugs):
    const valid32Design: RackDesign = {
      ...overCrossDesign,
      cables: [{ ...run64, quantity: 32 }],
    };
    const validLookup = (id: string) => (id === valid32Design.id ? valid32Design : undefined);
    expect(designIssues(lib, valid32Design).count).toBe(0);
    expect(computeDcMetrics(lib, validLookup, layout).warnings).toEqual([]);
    const validDcGroups = buildDcBomGroups(lib, validLookup, layout);
    expect(validDcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 64, unitW: 10 });
    expect(validDcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 64, unitW: 20 });
    expect(validDcGroups.dc.crossRack).toMatchObject([{ qty: 32, unitW: 20 }]);

    // 4. Quantity = 100 on 64-port switches without cross-rack marks warns on both endpoints and bills 0 over-capacity cables:
    const over100Design: RackDesign = {
      ...newDesign('over-100', 'Over 100 Rack', 'network-48ru-600'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-100',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 100,
        },
      ],
    };
    expect(cableIssues(lib, over100Design, over100Design.cables[0]!)).toEqual([
      'A SW1 needs 100 compatible in-rack port(s) for 800G OSFP AEC, only 64 available',
      'B SW2 needs 100 compatible in-rack port(s) for 800G OSFP AEC, only 64 available',
    ]);
    expect(computeRackMetrics(lib, over100Design).typicalW).toBe(3200);
    expect(buildRackBom(lib, over100Design).some((l) => l.kind === 'cable')).toBe(false);
  });

  it('handles multi-run contention, bound-port priority, same-device loopbacks, multi-leg 2xDR4 connectors, asymmetric reverse fallback, CPO laser cages, and optical reach limits', () => {
    const cpoWithOsfpLaser: DeviceDefinition = {
      ...BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'switch-64x800g-osfp')!,
      id: 'cpo-mmc16-osfp-laser',
      name: '64x800G CPO Switch (MMC-16 + OSFP Laser)',
      ports: [
        {
          id: 'mmc',
          label: 'MMC-16',
          role: 'data',
          formFactor: 'MMC-16',
          count: 64,
          speedGbps: 800,
          lanes: 8,
          face: 'front',
          rows: 4,
          breakoutModes: [],
          opticalEngine: 'cpo',
          reaches: ['DR8'],
        },
        {
          id: 'els',
          label: 'Laser',
          role: 'laser',
          formFactor: 'OSFP',
          count: 8,
          speedGbps: 0,
          lanes: 1,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cpoWithOsfpLaser],
      cableMedia: [breakoutAec4x100],
      variants: [acmeAec800Sku],
    });

    // 1. Multi-run contention: first run (`×32` SW1 <-> SW3) succeeds and stays billed, second run (`×40` SW1 <-> SW2) exceeds remaining 32 ports on SW1:
    const multiRunRack: RackDesign = {
      ...newDesign('multi-run', 'Multi-Run Rack', 'network-48ru-600'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('sw3', 'switch-64x800g-osfp', 'SW3', { kind: 'rack', position: 5, face: 'front' }),
      ],
      cables: [
        {
          id: 'r-ok-32',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw3', portRef: '' }],
          route: 'left',
          lengthM: 1,
          quantity: 32,
        },
        {
          id: 'r-over-40',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          lengthM: 1,
          quantity: 40,
        },
      ],
    };
    expect(cableIssues(lib, multiRunRack, multiRunRack.cables[0]!)).toEqual([]);
    expect(cableIssues(lib, multiRunRack, multiRunRack.cables[1]!)).toEqual([
      'A SW1 needs 40 compatible in-rack port(s) for 800G OSFP AEC, only 32 available (32 already connected)',
    ]);
    const multiBomCables = buildRackBom(lib, multiRunRack).filter((l) => l.kind === 'cable');
    expect(multiBomCables).toMatchObject([{ qty: 32, unitW: 20 }]);

    // 2. Bound-port priority regardless of array order: `[Port: any ×64, bound osfp/1 ×1]` keeps bound `osfp/1` valid and flags `Port: any ×64`:
    const boundAfterUnbound: RackDesign = {
      ...newDesign('bound-prio', 'Bound Priority Rack', 'network-48ru-600'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'u-64',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 64,
        },
        {
          id: 'b-1',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
          route: 'left',
          quantity: 1,
        },
      ],
    };
    expect(cableIssues(lib, boundAfterUnbound, boundAfterUnbound.cables[1]!)).toEqual([]);
    expect(cableIssues(lib, boundAfterUnbound, boundAfterUnbound.cables[0]!)).toEqual([
      'A SW1 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 63 available (1 already connected)',
      'B SW2 needs 64 compatible in-rack port(s) for 800G OSFP AEC, only 63 available (1 already connected)',
    ]);

    // 3. Same-device loopback `SW1 any -> SW1 any`: 32 cables (64 plugs) fits; 40 cables (80 plugs) warns `A/B SW1 needs 80 ...`:
    const loopOk: RackDesign = {
      ...newDesign('loop-ok', 'Loopback OK', 'network-48ru-600'),
      placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      cables: [
        {
          id: 'loop-32',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 32,
        },
      ],
    };
    expect(cableIssues(lib, loopOk, loopOk.cables[0]!)).toEqual([]);
    const loopOver: RackDesign = {
      ...loopOk,
      cables: [{ ...loopOk.cables[0]!, quantity: 40 }],
    };
    expect(cableIssues(lib, loopOver, loopOver.cables[0]!)).toEqual([
      'A/B SW1 needs 80 compatible in-rack port(s) for 800G OSFP AEC, only 64 available',
    ]);

    // 4. Multi-leg `2xDR4` (`128` MPO-12 connectors on 64 OSFP ports): Quantity 129 reports `connector(s)` vs `128 available`:
    const dualLegOver: RackDesign = {
      ...newDesign('dual-over', 'Dual-Leg Over', 'network-48ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
        },
        newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 20, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-129',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 129,
        },
      ],
    };
    expect(cableIssues(lib, dualLegOver, dualLegOver.cables[0]!)).toEqual([
      'A SW1 needs 129 compatible in-rack connector(s) for MPO-12F to MPO-12F SMF patch (12F, Type B), only 128 available',
    ]);

    // 5. Asymmetric `4x2` MPO-8 shuffle flips orientation when forward (`4` on SW1) exceeds SW1's 2 free legs while reverse (`2` on SW1, `4` on SW2) fits:
    const asymShuffleRack: RackDesign = {
      ...newDesign('asym-shuf', 'Asym Shuffle Rack', 'network-48ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { reach: 'DR4' },
            'qsfpdd/2': { reach: 'DR4' },
          },
        },
        {
          ...newPlacement('sw2', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { reach: 'DR4' },
            'qsfpdd/2': { reach: 'DR4' },
            'qsfpdd/3': { reach: 'DR4' },
            'qsfpdd/4': { reach: 'DR4' },
          },
        },
      ],
      cables: [
        {
          id: 'c-4x2',
          mediaId: 'mpo8-4x2-shuffle-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 1,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toBe(true);
    expect(cableRunEndOrientation(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toEqual({
      fromSide: 'b',
      toSide: 'a',
    });
    expect(cableIssues(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toEqual([]);

    // 6. CPO switch with `role: 'laser'` OSFP cages (`speedGbps: 0`) never matches `Port: any` OSFP AEC cables:
    const cpoRack: RackDesign = {
      ...newDesign('cpo-rack', 'CPO Rack', 'network-48ru-600'),
      placements: [
        newPlacement('cpo1', cpoWithOsfpLaser.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('cpo2', cpoWithOsfpLaser.id, 'SW2', { kind: 'rack', position: 5, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-osfp-laser',
          mediaId: 'aec-800g',
          from: [{ placementId: 'cpo1', portRef: '' }],
          to: [{ placementId: 'cpo2', portRef: '' }],
          route: 'left',
          quantity: 8,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, cpoRack, cpoRack.cables[0]!)).toBe(false);
    expect(cableIssues(lib, cpoRack, cpoRack.cables[0]!)).toEqual([
      'A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);

    // 7. Optical transceiver `reachM` check works on `Port: any` fiber runs (`600 m > 500 m` DR8 max reach):
    const overReachFiber: RackDesign = {
      ...newDesign('reach-rack', 'Reach Check Rack', 'network-48ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8' } },
        },
        {
          ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8' } },
        },
      ],
      cables: [
        {
          id: 'c-long-smf',
          mediaId: 'mpo16-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          lengthM: 600,
          quantity: 4,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, overReachFiber, overReachFiber.cables[0]!)).toBe(true);
    expect(cableIssues(lib, overReachFiber, overReachFiber.cables[0]!)).toEqual([
      'MPO-16F to MPO-16F SMF patch (16F, Type B) length 600 m exceeds 800G OSFP DR8 IHS max reach 500 m',
    ]);
  });
});
