import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CableEditor } from '../../features/designer/cable-editor';
import { CablesPanel } from '../../features/designer/cables-panel';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { rackSummary } from '../../features/layout/rack-summary';
import { RowDrawing } from '../../features/layout/row-drawing';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { lineTotalW } from '../bom/types';
import type { ItemVariant } from '../items/types';
import { assignTiles } from '../layout/assign';
import { crossPairLengths, planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { cableRunEndOrientation, compatibleWiredLegsByPort, isCompatibleCableRun } from './cabling';
import { cableIssues } from './connectors';
import { toggleCrossRack } from './cross-rack';
import { designIssues, rackDesignCableWarnings } from './issues';
import { computeRackMetrics } from './metrics';
import { newPlacement } from './placement';
import type { CableRun, RackDesign } from './types';

describe('Port: any compatibility and non-cross-rack port capacity validation', () => {
  const frame = rackFrame({ id: 'rack-48', units: 48 });
  const osfpSwitch = device({
    id: 'sw-osfp',
    name: '8x800G OSFP Switch',
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G'],
      }),
    ],
  });
  const qsfpddSwitch = device({
    id: 'sw-qdd',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8 })],
  });
  const fiberHousing = device({
    id: 'fiber-housing',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        formFactor: 'MPO-8',
        count: 24,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
      }),
    ],
  });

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
  const noopEditor = {} as DesignEditor;

  it('warns and excludes incompatible Port: any runs (optical DR8 vs AEC, speed mismatch, SMF vs MMF) from panels, metrics, and BOMs', () => {
    const lib = library({
      devices: [osfpSwitch],
      racks: [frame],
      variants: [acmeAec800Sku, acmeAec1600Sku],
    });

    const runAec: CableRun = {
      id: 'c-aec-8',
      mediaId: 'aec-800g',
      itemId: acmeAec800Sku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      lengthM: 1,
      quantity: 8,
    };

    const dr8Design = rackDesign({
      id: 'switch-rack',
      abbr: 'SWR',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8', opticId: 'osfp-800g-dr8-ihs', cableId: 'mpo16-smf' } },
        },
        {
          ...newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8', opticId: 'osfp-800g-dr8-ihs', cableId: 'mpo16-smf' } },
        },
      ],
      cables: [runAec],
    });

    expect(isCompatibleCableRun(lib, dr8Design, runAec)).toBe(false);
    expect(cableIssues(lib, dr8Design, runAec)).toEqual([
      'A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);
    expect(designIssues(lib, dr8Design).count).toBe(2);
    expect(rackDesignCableWarnings(lib, dr8Design)).toEqual([
      'SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'SW1 → SW2: B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);

    const cablesPanelHtml = renderToStaticMarkup(
      <CablesPanel lib={lib} design={dr8Design} editor={noopEditor} selectedId={runAec.id} onSelect={() => {}} />,
    );
    expect(cablesPanelHtml).toContain('SW1 → SW2 · left · ×8 ⚠');
    expect(cablesPanelHtml).toContain('A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)');
    expect(cablesPanelHtml).toContain('B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)');

    const cableEditorHtml = renderToStaticMarkup(
      <CableEditor lib={lib} design={dr8Design} editor={noopEditor} c={runAec} />,
    );
    expect(cableEditorHtml).toContain('class="warn">A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)<');

    const rackMetrics = computeRackMetrics(lib, dr8Design);
    expect(rackMetrics.typicalW).toBe(3200);
    expect(rackMetrics.maxW).toBe(5600);

    const flatBom = buildRackBom(lib, dr8Design);
    expect(flatBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')).toMatchObject({ qty: 16 });
    expect(flatBom.find((l) => l.key === 'portcable:mpo16-smf')).toMatchObject({ qty: 16 });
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
    expect(rackSummaryHtml).not.toContain('3.36 kW');
    expect(rackSummaryHtml).toContain('SW1 → SW2: A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)');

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

    const speedMismatch = rackDesign({
      id: 'speed-rack',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-1600g',
          mediaId: 'aec-1600g',
          itemId: acmeAec1600Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
      ],
    });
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
          quantity: 4,
        },
      ],
    };
    expect(isCompatibleCableRun(lib, mmfOnDr8, mmfOnDr8.cables[0]!)).toBe(false);
    expect(cableIssues(lib, mmfOnDr8, mmfOnDr8.cables[0]!)).toEqual([
      'A SW1 has no compatible ports for MPO-16F to MPO-16F MMF (OM4) patch (16F, Type B) (MPO-16F MMF)',
      'B SW2 has no compatible ports for MPO-16F to MPO-16F MMF (OM4) patch (16F, Type B) (MPO-16F MMF)',
    ]);
  });

  it('warns when Port: any Quantity exceeds non-cross-rack port capacity and avoids double-billing alongside port-attached and cross-rack cables', () => {
    const lib = library({ devices: [osfpSwitch], racks: [frame], variants: [acmeAec800Sku] });
    const crossIndices = [1, 2, 3, 4];

    const baseTwoSwitches = rackDesign({
      id: 'aec-rack',
      abbr: 'AEC',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
        {
          ...newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      bomItems: { 'aec-800g': acmeAec800Sku.id },
    });
    const crossMarks = toggleCrossRack(
      baseTwoSwitches,
      crossIndices.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const run8: CableRun = {
      id: 'c-over-cross',
      mediaId: 'aec-800g',
      itemId: acmeAec800Sku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      lengthM: 1,
      quantity: 8,
    };
    const overCrossDesign: RackDesign = { ...baseTwoSwitches, crossRack: crossMarks, cables: [run8] };

    expect(isCompatibleCableRun(lib, overCrossDesign, run8)).toBe(false);
    expect(cableIssues(lib, overCrossDesign, run8)).toEqual([
      'A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
    ]);
    expect(rackDesignCableWarnings(lib, overCrossDesign)).toEqual([
      'SW1 → SW2: A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
    ]);
    expect(compatibleWiredLegsByPort(lib, overCrossDesign, 'sw1').size).toBe(0);
    expect(compatibleWiredLegsByPort(lib, overCrossDesign, 'sw2').size).toBe(0);

    const cablesPanelHtml = renderToStaticMarkup(
      <CablesPanel lib={lib} design={overCrossDesign} editor={noopEditor} selectedId={run8.id} onSelect={() => {}} />,
    );
    expect(cablesPanelHtml).toContain('SW1 → SW2 · left · ×8 ⚠');
    expect(cablesPanelHtml).toContain(
      'A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
    );

    const overRackMetrics = computeRackMetrics(lib, overCrossDesign);
    expect(overRackMetrics.typicalW).toBe(3360);
    expect(overRackMetrics.maxW).toBe(5760);
    const overRackBom = buildRackBom(lib, overCrossDesign);
    expect(overRackBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 16, unitW: 10 });
    expect(overRackBom.find((l) => l.key.startsWith('cable:aec-800g@'))).toBeUndefined();
    expect(buildRackBomTree(lib, overCrossDesign)!.children.find((n) => n.key === 'cables')).toBeUndefined();

    const overSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={overCrossDesign} />);
    expect(overSummaryHtml).toContain('3.36 kW');
    expect(overSummaryHtml).toContain(
      'SW1 → SW2: A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
    );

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
      'C01-Row1-01: SW1 → SW2: A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
      'C01-Row1-02: SW1 → SW2: A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 marked cross-rack)',
    ]);
    const overDcGroups = buildDcBomGroups(lib, overLookup, layout);
    expect(overDcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 24, unitW: 10 });
    expect(overDcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@'))).toBeUndefined();
    expect(overDcGroups.dc.crossRack).toMatchObject([{ qty: 4, unitW: 20 }]);
    expect(buildDcBom(lib, overLookup, layout).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(overDcMetrics.typicalW);

    const valid4Design: RackDesign = { ...overCrossDesign, cables: [{ ...run8, quantity: 4 }] };
    const validLookup = (id: string) => (id === valid4Design.id ? valid4Design : undefined);
    expect(designIssues(lib, valid4Design).count).toBe(0);
    expect(computeDcMetrics(lib, validLookup, layout).warnings).toEqual([]);
    const validDcGroups = buildDcBomGroups(lib, validLookup, layout);
    expect(validDcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 8, unitW: 10 });
    expect(validDcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 8, unitW: 20 });
    expect(validDcGroups.dc.crossRack).toMatchObject([{ qty: 4, unitW: 20 }]);

    const over12Design = rackDesign({
      id: 'over-12',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-12',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 12,
        },
      ],
    });
    expect(cableIssues(lib, over12Design, over12Design.cables[0]!)).toEqual([
      'A SW1 needs 12 compatible in-rack port(s) for 800G OSFP AEC, only 8 available',
      'B SW2 needs 12 compatible in-rack port(s) for 800G OSFP AEC, only 8 available',
    ]);
    expect(computeRackMetrics(lib, over12Design).typicalW).toBe(3200);
    expect(buildRackBom(lib, over12Design).some((l) => l.kind === 'cable')).toBe(false);
  });

  it('handles multi-run contention, bound-port priority, loopbacks, multi-leg 2xDR4, asymmetric reverse fallback, CPO laser cages, and optical reach limits', () => {
    const cpoWithOsfpLaser = device({
      id: 'cpo-mmc16-osfp-laser',
      name: 'CPO Switch (MMC-16 + OSFP Laser)',
      ports: [
        portGroup({
          id: 'mmc',
          formFactor: 'MMC-16',
          count: 8,
          speedGbps: 800,
          lanes: 8,
          opticalEngine: 'cpo',
          reaches: ['DR8'],
        }),
        portGroup({ id: 'els', role: 'laser', formFactor: 'OSFP', count: 4, speedGbps: 0, lanes: 1 }),
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    });
    const lib = library({
      devices: [osfpSwitch, qsfpddSwitch, fiberHousing, cpoWithOsfpLaser],
      racks: [frame],
      variants: [acmeAec800Sku],
    });

    const multiRunRack = rackDesign({
      id: 'multi-run',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('sw3', osfpSwitch.id, 'SW3', { kind: 'rack', position: 5, face: 'front' }),
      ],
      cables: [
        {
          id: 'r-ok-4',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw3', portRef: '' }],
          route: 'left',
          lengthM: 1,
          quantity: 4,
        },
        {
          id: 'r-over-5',
          mediaId: 'aec-800g',
          itemId: acmeAec800Sku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          lengthM: 1,
          quantity: 5,
        },
      ],
    });
    expect(cableIssues(lib, multiRunRack, multiRunRack.cables[0]!)).toEqual([]);
    expect(cableIssues(lib, multiRunRack, multiRunRack.cables[1]!)).toEqual([
      'A SW1 needs 5 compatible in-rack port(s) for 800G OSFP AEC, only 4 available (4 already connected)',
    ]);
    expect(buildRackBom(lib, multiRunRack).filter((l) => l.kind === 'cable')).toMatchObject([{ qty: 4, unitW: 20 }]);

    const boundAfterUnbound = rackDesign({
      id: 'bound-prio',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'u-8',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 8,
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
    });
    expect(cableIssues(lib, boundAfterUnbound, boundAfterUnbound.cables[1]!)).toEqual([]);
    expect(cableIssues(lib, boundAfterUnbound, boundAfterUnbound.cables[0]!)).toEqual([
      'A SW1 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 7 available (1 already connected)',
      'B SW2 needs 8 compatible in-rack port(s) for 800G OSFP AEC, only 7 available (1 already connected)',
    ]);

    const loopOk = rackDesign({
      id: 'loop-ok',
      templateId: frame.id,
      placements: [newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      cables: [
        {
          id: 'loop-4',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
      ],
    });
    expect(cableIssues(lib, loopOk, loopOk.cables[0]!)).toEqual([]);
    const loopOver: RackDesign = { ...loopOk, cables: [{ ...loopOk.cables[0]!, quantity: 5 }] };
    expect(cableIssues(lib, loopOver, loopOver.cables[0]!)).toEqual([
      'A/B SW1 needs 10 compatible in-rack port(s) for 800G OSFP AEC, only 8 available',
    ]);

    const dualLegOver = rackDesign({
      id: 'dual-over',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
        },
        newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 20, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-17',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 17,
        },
      ],
    });
    expect(cableIssues(lib, dualLegOver, dualLegOver.cables[0]!)).toEqual([
      'A SW1 needs 17 compatible in-rack connector(s) for MPO-12F to MPO-12F SMF patch (12F, Type B), only 16 available',
    ]);

    const asymShuffleRack = rackDesign({
      id: 'asym-shuf',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: { 'qsfpdd/1': { reach: 'DR4' }, 'qsfpdd/2': { reach: 'DR4' } },
        },
        {
          ...newPlacement('sw2', qsfpddSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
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
    });
    expect(isCompatibleCableRun(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toBe(true);
    expect(cableRunEndOrientation(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toEqual({
      fromSide: 'b',
      toSide: 'a',
    });
    expect(cableIssues(lib, asymShuffleRack, asymShuffleRack.cables[0]!)).toEqual([]);

    const cpoRack = rackDesign({
      id: 'cpo-rack',
      templateId: frame.id,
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
          quantity: 4,
        },
      ],
    });
    expect(isCompatibleCableRun(lib, cpoRack, cpoRack.cables[0]!)).toBe(false);
    expect(cableIssues(lib, cpoRack, cpoRack.cables[0]!)).toEqual([
      'A SW1 has no compatible ports for 800G OSFP AEC (800G OSFP)',
      'B SW2 has no compatible ports for 800G OSFP AEC (800G OSFP)',
    ]);

    const overReachFiber = rackDesign({
      id: 'reach-rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR8' } },
        },
        {
          ...newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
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
    });
    expect(isCompatibleCableRun(lib, overReachFiber, overReachFiber.cables[0]!)).toBe(true);
    expect(cableIssues(lib, overReachFiber, overReachFiber.cables[0]!)).toEqual([
      'MPO-16F to MPO-16F SMF patch (16F, Type B) length 600 m exceeds 800G OSFP DR8 IHS max reach 500 m',
    ]);
  });
});
