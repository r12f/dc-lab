import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bomTreeToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree, treeLines } from '../domain/bom/rack-bom-tree';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { activeCableW, placementPortCableProblems, portItemCounts, resolvePlacedPort, unwiredPortCableLegs } from '../domain/design/optics';
import { newPlacement } from '../domain/design/placement';
import type { Placement } from '../domain/design/types';
import { resolvePort } from '../domain/device/port-settings';
import { newLayout } from '../domain/layout/factory';
import { computeFloorPlan } from '../domain/layout/floor-plan';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../domain/layout/metrics';
import { newCable, newOptic, withPackaging, withPigtail } from '../domain/optics/factory';
import type { CableMedia, OpticDefinition } from '../domain/optics/types';
import { compatibleCables, portCableFits } from '../domain/ports/optic-match';
import { DesignInspector } from '../features/designer/design-inspector';
import { GroupOpticsEditor } from '../features/designer/group-optics-editor';
import { PortConfigEditor } from '../features/designer/port-config-editor';
import { RackElevation } from '../features/designer/rack-elevation';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { DeviceDrawing } from '../features/devices/drawing/device-drawing';
import { rackSummary } from '../features/layout/rack-summary';
import { RowDrawing } from '../features/layout/row-drawing';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';
import { render, setSelectValue } from '../test/ui';
import { PortSettingFields } from '../ui/port-setting-fields';

function makeEditor(updatePlacement: DesignEditor['updatePlacement'] = () => {}): DesignEditor {
  return {
    addDevice: () => ({}),
    moveTo: () => undefined,
    setRepeat: () => undefined,
    updatePlacement,
    duplicatePlacement: () => ({}),
    removePlacement: () => {},
    addCable: () => '',
    addCables: () => [],
    updateCable: () => {},
    removeCable: () => {},
    setCrossRack: () => {},
    rename: () => {},
    setAbbr: () => {},
    setTemplate: () => {},
    pickBomItem: () => {},
    setSiAdjustable: () => {},
  };
}

describe('Port-attached cableId compatibility, UI invalidation pruning, and BOM/power exclusion', () => {
  const frame42 = rackFrame({ id: 'rk-42-pc', units: 42 });
  const customAec: CableMedia = {
    ...newCable('vendora-800g-osfp-aec'),
    name: 'VendorA 800G OSFP AEC',
    type: 'aec',
    speedGbps: 800,
    powerWPerEnd: 9,
    ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
  };
  const customBreakoutAec: CableMedia = {
    ...newCable('vendora-1600g-2x800g-osfp-aec'),
    name: 'VendorA 1.6T to 2x800G OSFP AEC',
    type: 'aec',
    speedGbps: 1600,
    powerWPerEnd: 9,
    ends: { a: { count: 2, connector: 'OSFP' }, b: { count: 2, connector: 'OSFP' } },
  };
  const baseOsfpGroup = portGroup({
    id: 'osfp',
    label: 'OSFP',
    formFactor: 'OSFP',
    heatSink: 'IHS',
    count: 64,
    speedGbps: 800,
    lanes: 8,
    breakoutModes: ['1x800G', '2x400G', '1x400G'],
  });
  const swWithProfiles = device({
    id: 'sw-64x800g-profiles',
    name: '64x800G OSFP Switch',
    height: { units: 2 },
    power: { typicalW: 1200, maxW: 1800 },
    ports: [baseOsfpGroup],
    breakoutProfiles: [
      { id: 'empty', name: 'Empty cages', groupDefaults: {}, overrides: {} },
      { id: 'dr8', name: '800G DR8', groupDefaults: { osfp: { mode: '1x800G', reach: 'DR8' } }, overrides: {} },
    ],
    defaultProfileId: 'empty',
  });
  const mgmtSw = device({
    id: 'sw-mgmt-rj45',
    name: '48x1G Mgmt Switch',
    ports: [portGroup({ id: 'rj45', label: 'RJ45', role: 'data', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });

  it('clears invalidated cableId on Module Type, Speed, Module, and Breakout profile edits in Rack Designer without double-billing cables or AEC power', async () => {
    const femalePigtailDr8: OpticDefinition = withPigtail(
      withPackaging(
        { ...newOptic('osfp-800g-dr8-pigtail-f', 'pigtail'), name: '800G OSFP DR8 Pigtail (F)', heatSink: 'IHS', powerW: 16 },
        'pigtail',
      ),
      { count: 1, connector: 'MPO-16', fiberType: 'fiber-sm', lengthM: 1, gender: 'female' },
    );
    const maleMpo16Patch: CableMedia = {
      ...newCable('mpo16m-mpo16f-smf'),
      name: 'MPO-16M to MPO-16M SMF patch',
      type: 'fiber-sm',
      fiberCount: 16,
      ends: { a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' }, b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' } },
    };
    const femaleMpo16Patch: CableMedia = {
      ...newCable('mpo16f-mpo16f-smf'),
      name: 'MPO-16F to MPO-16F SMF patch',
      type: 'fiber-sm',
      fiberCount: 16,
      ends: { a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'female' }, b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'female' } },
    };

    const lib = library({
      racks: [frame42],
      devices: [swWithProfiles],
      optics: [femalePigtailDr8],
      cableMedia: [customAec, customBreakoutAec, maleMpo16Patch, femaleMpo16Patch],
    });

    let design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame42.id,
      placements: [
        {
          ...newPlacement('sw1', swWithProfiles.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: customBreakoutAec.id } },
        },
      ],
    });

    const aecMetrics = computeRackMetrics(lib, design);
    expect(aecMetrics.warnings).toEqual([]);
    expect(aecMetrics.typicalW).toBe(swWithProfiles.power.typicalW + 64 * 9);
    expect(aecMetrics.maxW).toBe(swWithProfiles.power.maxW + 64 * 9);
    const aecBom = buildRackBom(lib, design);
    expect(aecBom.find((l) => l.itemTypeId === customBreakoutAec.id)).toMatchObject({ qty: 32, unitW: 18 });
    expect(aecBom.some((l) => l.kind === 'optic')).toBe(false);

    const makeElement = () => (
      <DesignInspector
        lib={lib}
        design={design}
        tab="placement"
        onTabChange={() => {}}
        placementId="sw1"
        onSelectPlacement={() => {}}
        onSelectCable={() => {}}
        editor={makeEditor((id, fn) => {
          design = { ...design, placements: design.placements.map((p) => (p.id === id ? fn(p) : p)) };
          view.rerender(makeElement());
        })}
        onError={() => {}}
      />
    );

    const view = await render(makeElement());

    const findSelectByLabel = (labelText: string) => {
      const lbl = view.container.queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent === labelText)[0];
      const sel = lbl?.querySelector('select');
      if (!sel) throw new Error(`Missing select for label "${labelText}"`);
      return sel;
    };

    const moduleTypeSel = findSelectByLabel('Module Type');
    expect(moduleTypeSel.value).toBe('AEC');
    setSelectValue(moduleTypeSel, 'DR8');

    expect(design.placements[0]!.groupSettings).toEqual({ osfp: { reach: 'DR8' } });
    expect(findSelectByLabel('Cable (fits MPO-16)').value).toBe('__inherit');

    const dr8Optic = lib.optics.get('osfp-800g-dr8-ihs')!;
    const dr8Metrics = computeRackMetrics(lib, design);
    expect(dr8Metrics.warnings).toEqual([]);
    expect(designIssues(lib, design).count).toBe(0);
    expect(dr8Metrics.typicalW).toBe(swWithProfiles.power.typicalW + 64 * dr8Optic.powerW);
    expect(dr8Metrics.maxW).toBe(swWithProfiles.power.maxW + 64 * dr8Optic.powerW);
    const dr8Bom = buildRackBom(lib, design);
    expect(dr8Bom.find((l) => l.itemTypeId === dr8Optic.id)).toMatchObject({ qty: 64, unitW: dr8Optic.powerW });
    expect(dr8Bom.some((l) => l.kind === 'cable')).toBe(false);
    expect(bomTreeToCsv(buildRackBomTree(lib, design)!)).not.toContain('AEC');

    setSelectValue(findSelectByLabel('Cable (fits MPO-16)'), femaleMpo16Patch.id);
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(femaleMpo16Patch.id);
    setSelectValue(findSelectByLabel('Module'), femalePigtailDr8.id);
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

    setSelectValue(findSelectByLabel('Cable (fits MPO-16)'), maleMpo16Patch.id);
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(maleMpo16Patch.id);
    setSelectValue(findSelectByLabel('Module Type'), 'AEC');
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

    setSelectValue(findSelectByLabel('Cable (fits OSFP)'), customAec.id);
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(customAec.id);
    setSelectValue(findSelectByLabel('Speed / breakout'), '2x400G');
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(customAec.id);
    setSelectValue(findSelectByLabel('Speed / breakout'), '1x400G');
    expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

    design = {
      ...design,
      placements: design.placements.map((p) =>
        p.id === 'sw1'
          ? {
              ...p,
              breakoutProfileId: 'empty',
              groupSettings: { osfp: { cableId: customAec.id } },
              portSettings: {
                'osfp/1': { cableId: customAec.id },
                'osfp/2': { reach: 'AEC', cableId: customAec.id },
              },
            }
          : p,
      ),
    };
    view.rerender(makeElement());
    setSelectValue(findSelectByLabel('Breakout profile'), 'dr8');

    expect(design.placements[0]!.breakoutProfileId).toBe('dr8');
    expect(design.placements[0]!.groupSettings).toEqual({});
    expect(design.placements[0]!.portSettings).toEqual({
      'osfp/2': { reach: 'AEC', cableId: customAec.id },
    });
  });

  it('surfaces stale cableId as (incompatible)/(unknown) and excludes phantom cables and power across Rack Designer and DC Layout', () => {
    const lib = library({
      racks: [frame42],
      devices: [swWithProfiles, mgmtSw],
      cableMedia: [customAec, customBreakoutAec],
    });
    const osfp = swWithProfiles.ports[0]!;
    const dr8Optic = lib.optics.get('osfp-800g-dr8-ihs')!;

    const swPlacement: Placement = {
      ...newPlacement('sw1', swWithProfiles.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { reach: 'DR8', cableId: customBreakoutAec.id } },
      portSettings: { 'osfp/2': { reach: 'DR8', cableId: 'deleted-legacy-cable' } },
    };
    const design = rackDesign({
      id: 'stale-rack',
      name: 'Switch Rack',
      templateId: frame42.id,
      placements: [swPlacement],
    });

    const groupFieldHtml = renderToStaticMarkup(
      <GroupOpticsEditor lib={lib} device={swWithProfiles} placement={swPlacement} onChange={() => {}} />,
    );
    expect(groupFieldHtml).toContain('VendorA 1.6T to 2x800G OSFP AEC (incompatible)');

    const portFieldHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={swWithProfiles} placement={swPlacement} portRef="osfp/2" onChange={() => {}} />,
    );
    expect(portFieldHtml).toContain('deleted-legacy-cable (unknown)');
    expect(portFieldHtml).toContain('Effective: 1x800G · DR8 · 800G OSFP DR8 IHS · no cable');

    const resolvedOsfp1 = resolvePlacedPort(lib, swWithProfiles, swPlacement, 'osfp/1')!;
    expect(resolvedOsfp1.optic?.id).toBe(dr8Optic.id);
    expect(resolvedOsfp1.cableId).toBeUndefined();
    expect(unwiredPortCableLegs(lib, design, 'sw1', 'osfp/1')).toBeUndefined();

    const counts = portItemCounts(lib, swWithProfiles, swPlacement, design);
    expect(counts.optics.get(dr8Optic.id)).toBe(64);
    expect([...counts.cables.entries()]).toEqual([]);
    expect([...counts.cablePlugs.entries()]).toEqual([]);
    expect(activeCableW(lib, design, swWithProfiles, swPlacement)).toBe(0);

    const faceplateSvg = renderToStaticMarkup(
      <DeviceDrawing
        device={swWithProfiles}
        ctx={{ lib, resolve: (r) => resolvePlacedPort(lib, swWithProfiles, swPlacement, r), selectedPorts: new Set() }}
      />,
    );
    expect(faceplateSvg).not.toContain('VendorA 1.6T to 2x800G OSFP AEC');

    expect(placementPortCableProblems(lib, swWithProfiles, swPlacement)).toEqual([
      'OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(swWithProfiles.power.typicalW + 64 * dr8Optic.powerW);
    expect(metrics.maxW).toBe(swWithProfiles.power.maxW + 64 * dr8Optic.powerW);
    expect(metrics.warnings).toEqual([
      'SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'SW1: osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    const issues = designIssues(lib, design);
    expect(issues.count).toBe(2);
    expect(issues.placements.get('sw1')).toEqual([
      'OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    expect(issues.rack).toEqual([]);
    expect(buildRackBom(lib, design).some((l) => l.kind === 'cable')).toBe(false);
    expect(treeLines(buildRackBomTree(lib, design)).some((l) => l.kind === 'cable')).toBe(false);

    const elevationSvg = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={design}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevationSvg).toContain('cable &quot;VendorA 1.6T to 2x800G OSFP AEC&quot; is incompatible with MPO-16 (DR8)');

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(summaryHtml).toContain('SW1: OSFP: cable &quot;VendorA 1.6T to 2x800G OSFP AEC&quot; is incompatible with MPO-16 (DR8)');
    expect(summaryHtml).toContain('SW1: osfp/2: unknown cable &quot;deleted-legacy-cable&quot;');

    const rowAdded = addRowAfter(newLayout('dc-stale', 'Hall 1'));
    const layout = {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'R01-01' }],
    };
    const designs = (id: string) => (id === design.id ? design : undefined);
    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.typicalW).toBe(metrics.typicalW);
    expect(dcMetrics.maxW).toBe(metrics.maxW);
    expect(dcMetrics.rows[0]?.hasProblem).toBe(true);
    expect(dcMetrics.warnings).toEqual([
      'R01-01: SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'R01-01: SW1: osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    expect(buildDcBom(lib, designs, layout).some((l) => l.kind === 'cable')).toBe(false);
    expect(buildDcBomGroups(lib, designs, layout).inRack.some((l) => l.kind === 'cable')).toBe(false);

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
    expect(rowSvg).toContain('data-rack-problem="true"');
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(
      '⚠ SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
    );

    const mixedPlacement: Placement = {
      ...newPlacement('sw-mix', swWithProfiles.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { reach: 'AEC', cableId: customAec.id } },
      portSettings: { 'osfp/1': { reach: 'DR8' } },
    };
    const mixedDesign = rackDesign({ id: 'mixed-rack', templateId: frame42.id, placements: [mixedPlacement] });
    expect(designIssues(lib, mixedDesign).count).toBe(0);
    const mixedMetrics = computeRackMetrics(lib, mixedDesign);
    expect(mixedMetrics.warnings).toEqual([]);
    expect(mixedMetrics.typicalW).toBe(swWithProfiles.power.typicalW + dr8Optic.powerW + 63 * 9);
    const mixedBom = buildRackBom(lib, mixedDesign);
    expect(mixedBom.find((l) => l.itemTypeId === dr8Optic.id)?.qty).toBe(1);
    expect(mixedBom.find((l) => l.itemTypeId === customAec.id)?.qty).toBe(63);

    const mixedPortHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={swWithProfiles} placement={mixedPlacement} portRef="osfp/1" onChange={() => {}} />,
    );
    expect(mixedPortHtml).toContain('inherit (none)');
    expect(mixedPortHtml).not.toContain('inherit (VendorA 800G OSFP AEC)');

    const rj45Group = mgmtSw.ports[0]!;
    expect(compatibleCables(lib, rj45Group).some((c) => c.ends.a.connector === 'RJ45' || c.ends.b.connector === 'RJ45')).toBe(true);
    expect(portCableFits(rj45Group, customAec)).toBe(false);
    expect(resolvePort(lib, mgmtSw, `${rj45Group.id}/1`, undefined, { group: { cableId: customAec.id } })?.cableId).toBeUndefined();
    const passiveStaleHtml = renderToStaticMarkup(
      <PortSettingFields lib={lib} group={rj45Group} value={{ cableId: customAec.id }} onChange={() => {}} />,
    );
    expect(passiveStaleHtml).toContain('VendorA 800G OSFP AEC (incompatible)');
    expect(portCableFits(osfp, customAec, undefined, 'AEC', '1x800G')).toBe(true);
    expect(portCableFits(osfp, customAec, dr8Optic, 'DR8', '1x800G')).toBe(false);
  });
});
