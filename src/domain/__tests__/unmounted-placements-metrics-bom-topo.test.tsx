import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newRack, type RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { firstFreePosition, isUnmountedPlacement, newPlacement, placementProblem } from '../design/placement';
import { effectiveLengthM } from '../design/cabling';
import { computeRackMetrics } from '../design/metrics';
import { portItemCounts } from '../design/optics';
import type { CableRun, RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { RackElevation } from '../../features/designer/rack-elevation';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { CablesPanel } from '../../features/designer/cables-panel';
import { CableEditor } from '../../features/designer/cable-editor';
import { DeviceFilterMenu } from '../../features/designer/device-filter-menu';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { rackSummary } from '../../features/layout/rack-summary';
import { compatibleGroupRackDesigns, TopoInspector } from '../../features/topo/topo-inspector';
import { GenerateLayoutDialog } from '../../features/topo/generate-layout-dialog';
import { Button } from '../../ui/button';

function findButtons(node: ReactNode): ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>[] {
  const out: ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) {
      for (const c of n) walk(c);
      return;
    }
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown>>;
    if (el.type === Button) {
      out.push(el as ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>);
      return;
    }
    if (typeof el.type === 'function') {
      // Do not invoke hook components; inspect only hook-free wrappers (`Section`, `EndList`, etc.).
      const fn = el.type as (props: Record<string, unknown>) => ReactNode;
      if (fn.name === 'Section' || fn.name === 'EndList') {
        walk(fn(el.props));
        return;
      }
    }
    if (el.props.actions !== undefined) walk(el.props.actions as ReactNode);
    if (el.props.children !== undefined) walk(el.props.children as ReactNode);
  };
  walk(node);
  return out;
}

function makeEditor(captureAddCable?: (c: Omit<CableRun, 'id'>) => void, captureUpdateCable?: (fn: (c: CableRun) => CableRun) => void): DesignEditor {
  return {
    addDevice: () => ({}),
    moveTo: () => undefined,
    setRepeat: () => undefined,
    updatePlacement: () => {},
    duplicatePlacement: () => ({}),
    removePlacement: () => {},
    addCable: (c) => {
      captureAddCable?.(c);
      return 'c-added';
    },
    addCables: () => [],
    updateCable: (_id, fn) => {
      captureUpdateCable?.(fn);
    },
    removeCable: () => {},
    setCrossRack: () => {},
    rename: () => {},
    setAbbr: () => {},
    pickBomItem: () => {},
    setSiAdjustable: () => {},
  };
}

describe('Unmounted placements excluded across Rack Designer, DC Layout, and Topo Builder', () => {
  it('excludes unmounted rack/side placements and manual-length unmounted cables from Rack Designer metrics, BOM, filter menu, and + Cable defaults while surfacing warnings', () => {
    const shrunkRack: RackTemplate = {
      ...newRack('acme-42u-rack'),
      name: 'Acme 42U Rack',
      units: 2,
      sideElements: [newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1200, units: 2 })],
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [shrunkRack] });

    const spineRack = newDesign('spine-rack', 'Spine Rack', shrunkRack.id, 'SPN');
    const sw1 = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' });
    const sw2 = newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' });
    const pdu2 = newPlacement('pdu2', 'pdu-vertical-3ph', 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 });
    spineRack.placements.push(sw1, sw2, pdu2);
    spineRack.cables.push({
      id: 'c-unmounted-manual',
      mediaId: 'aec-800g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      lengthM: 2, // manual override set before shrinking Units 42 -> 2
      quantity: 1,
    });

    expect(spineRack.placements.map((p) => [p.label, isUnmountedPlacement(lib, spineRack, p)])).toEqual([
      ['SW1', false],
      ['SW2', true],
      ['PDU2', true],
    ]);

    // 1. Cable with manual lengthM touching unmounted SW2 resolves to 0 m and does not subtract port-attached cables from SW1:
    expect(effectiveLengthM(lib, spineRack, spineRack.cables[0]!)).toBe(0);
    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    const sw1WithPortCable = {
      ...sw1,
      groupSettings: { osfp: { cableId: 'aec-800g' } },
    };
    const designWithPortCable: RackDesign = {
      ...spineRack,
      placements: [sw1WithPortCable, sw2, pdu2],
    };
    expect(portItemCounts(lib, swDef, sw1WithPortCable, designWithPortCable).cablePlugs.get('aec-800g')).toBe(64);

    // 2. An unmounted placement straddling the boundary (`U2-3` on a `2RU` rack) never falsely marks mounted `U1-2` as overlapping:
    const straddlingDesign: RackDesign = {
      ...newDesign('straddle', 'Straddle Rack', shrunkRack.id, 'STR'),
      placements: [
        sw1,
        newPlacement('sw-straddle', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    };
    expect(placementProblem(lib, straddlingDesign, swDef, sw1.mount, sw1.id)).toBeUndefined();
    const oneRuMgmt = lib.devices.get('switch-48x1g-mgmt')!;
    const onlyUnmountedAtU2: RackDesign = {
      ...newDesign('u2-free', 'U2 Free', shrunkRack.id, 'U2F'),
      placements: [newPlacement('sw-unm', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 2, face: 'front' })],
    };
    expect(firstFreePosition(lib, onlyUnmountedAtU2, oneRuMgmt)).toBe(1);

    // 3. computeRackMetrics counts only mounted SW1 while still surfacing warnings for SW2 and PDU2:
    const m = computeRackMetrics(lib, spineRack);
    expect(m.usedUnits).toBe(2);
    expect(m.totalUnits).toBe(2);
    expect(m.deviceCount).toBe(1);
    expect(m.typicalW).toBe(1600);
    expect(m.maxW).toBe(2800);
    expect(m.deviceWeightKg).toBe(28);
    expect(m.totalWeightKg).toBe(shrunkRack.emptyWeightKg + shrunkRack.sideElements[0]!.weightKg + 28);
    expect(m.supplyCapacityW).toBe(0);
    expect(m.warnings).toContain('SW2: Does not fit (units 3-4 of 2)');
    expect(m.warnings).toContain('PDU2: Sidepod L has no slot 2');

    // 4. RackElevation subtitle reflects 2/2 RU and 1.60 kW typ while rendering Unmounted devices (2):
    const elevHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={spineRack}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevHtml).toContain('Acme 42U Rack · 2/2 RU · 1.60 kW typ');
    expect(elevHtml).not.toContain('4/2 RU');
    expect(elevHtml).toContain('Unmounted devices (2)');

    // 5. RackSummaryPanel and Rack BOM (flat + tree) bill Qty 1 for SW1 and 0 for unmounted SW2/PDU2/cables:
    const flatBom = buildRackBom(lib, spineRack);
    const treeBom = buildRackBomTree(lib, spineRack)!;
    expect(treeLines(treeBom).map((l) => [l.kind, l.item, l.qty])).toEqual(
      flatBom.map((l) => [l.kind, l.item, l.qty]),
    );
    expect(flatBom.filter((l) => l.kind === 'device').map((l) => [l.item, l.qty, l.notes])).toEqual([
      ['64x800G OSFP Switch (2PSU)', 1, ['SW1']],
    ]);
    expect(flatBom.filter((l) => l.kind === 'cable')).toEqual([]);

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={spineRack} />);
    expect(summaryHtml).toContain('2 / 2');
    expect(summaryHtml).toContain('28 / 1000 kg');
    expect(summaryHtml).toContain('SW2: Does not fit (units 3-4 of 2)');

    // Overlapping mounted devices exceeding totalUnits highlight `Units` stat with `.warn`:
    const threeRuRack: RackTemplate = { ...shrunkRack, id: 'three-ru', units: 3 };
    const lib3 = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [threeRuRack] });
    const overlapMounted: RackDesign = {
      ...newDesign('ov', 'Overlap Mounted', threeRuRack.id, 'OV'),
      placements: [
        newPlacement('a', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    };
    const overlapHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib3} design={overlapMounted} />);
    expect(overlapHtml).toMatch(/class="stat warn"[^>]*><div class="stat-label">Units<\/div><div class="stat-value">4 \/ 3<\/div>/);

    // 6. DeviceFilterMenu lists only mounted SW1:
    const filterHtml = renderToStaticMarkup(
      <DeviceFilterMenu
        lib={lib}
        design={spineRack}
        filter={{ hiddenDevices: new Set(), hiddenCables: new Set() }}
        onChange={() => {}}
      />,
    );
    expect(filterHtml).toContain('Devices 1/1');

    // 7. CablesPanel `+ Cable` skips unmounted `placements[0]` (and unmounted `startPlacementId`) in favor of mounted placements,
    // and disables `+ Cable` when 0 placements are mounted:
    const pdu1 = newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 });
    const unmountedFirstDesign: RackDesign = {
      ...newDesign('unm-first', 'Unmounted First', shrunkRack.id, 'UF'),
      placements: [sw2, sw1, pdu1],
    };
    let addedCable: Omit<CableRun, 'id'> | undefined;
    const panelTree = CablesPanel({
      lib,
      design: unmountedFirstDesign,
      editor: makeEditor((c) => {
        addedCable = c;
      }),
      startPlacementId: 'sw2', // unmounted!
      onSelect: () => {},
    });
    const addBtn = findButtons(panelTree)[0]!;
    expect(addBtn.props.disabled).toBe(false);
    addBtn.props.onClick?.();
    expect(addedCable?.from).toEqual([{ placementId: 'sw1', portRef: '' }]);
    expect(addedCable?.to).toEqual([{ placementId: 'pdu1', portRef: '' }]);

    const zeroMountedDesign: RackDesign = {
      ...newDesign('zero-mounted', 'Zero Mounted', shrunkRack.id, 'ZM'),
      placements: [sw2, pdu2],
    };
    const disabledBtn = findButtons(
      CablesPanel({
        lib,
        design: zeroMountedDesign,
        editor: makeEditor(),
        onSelect: () => {},
      }),
    )[0]!;
    expect(disabledBtn.props.disabled).toBe(true);

    // CableEditor `+ B connector` falls back to mounted `sw1` when previous endpoint on a broken breakout run is unmounted `sw2`:
    const breakoutRun: CableRun = {
      id: 'c-brk',
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    let updatedRun: CableRun | undefined;
    const editorHtml = renderToStaticMarkup(
      <CableEditor
        lib={lib}
        design={unmountedFirstDesign}
        editor={makeEditor(undefined, (fn) => {
          updatedRun = fn(breakoutRun);
        })}
        c={breakoutRun}
      />,
    );
    expect(editorHtml).toContain('+ B connector (1/2)');
    const editorNode = CableEditor({
      lib,
      design: unmountedFirstDesign,
      editor: makeEditor(undefined, (fn) => {
        updatedRun = fn(breakoutRun);
      }),
      c: breakoutRun,
    });
    const addBConn = findButtons(editorNode).find((b) => String(b.props.children).startsWith('+ B connector'));
    addBConn?.props.onClick?.();
    expect(updatedRun?.to[1]?.placementId).toBe('sw1');
  });

  it('excludes unmounted placements from DC Layout metrics/BOM/tooltips and Topo Builder compatibility, validation, and Generate Layout', () => {
    const acme2Ru: RackTemplate = {
      ...newRack('acme-42u-rack'),
      name: 'Acme 42U Rack',
      units: 2,
    };
    const acme1Ru: RackTemplate = {
      ...newRack('acme-1u-rack'),
      name: 'Acme 1U Rack',
      units: 1,
    };
    const spineRack: RackDesign = {
      ...newDesign('spine-rack', 'Spine Rack', acme2Ru.id, 'SPN'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }), // unmounted (U3-4 of 2)
      ],
    };
    const leafRack: RackDesign = {
      ...newDesign('leaf-rack', 'Leaf Rack', 'network-42ru-600', 'LF'),
      placements: [
        newPlacement('lf1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const zeroMountedRack: RackDesign = {
      ...newDesign('zero-mounted-rack', 'Zero Mounted Rack', acme1Ru.id, 'ZMR'),
      placements: [
        newPlacement('zm1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }), // 2RU in 1RU rack -> unmounted
      ],
    };

    const rackDesigns = [leafRack, spineRack, zeroMountedRack];
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      racks: [acme2Ru, acme1Ru],
    });
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    // 1. Direct DC Layout assignment of 2 Spine Racks counts 2 mounted switches (not 4) in metrics, BOM, and tooltip:
    const rowAdded = addRowAfter(newLayout('dc-manual', 'Manual Hall'));
    const manualLayout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: spineRack.id, label: 'R1-01' },
        { id: 'a2', rowId: rowAdded.id!, startTile: 1, designId: spineRack.id, label: 'R1-02' },
      ],
    };
    const dcM = computeDcMetrics(lib, designs, manualLayout);
    expect(dcM.typicalW).toBe(3200);
    expect(dcM.maxW).toBe(5600);
    const manualBom = buildDcBom(lib, designs, manualLayout);
    expect(manualBom.filter((l) => l.kind === 'device').map((l) => [l.item, l.qty, l.unitW * l.qty])).toEqual([
      ['64x800G OSFP Switch (2PSU)', 2, 3200],
    ]);
    const tip = rackSummary(lib, designs, manualLayout.assignments[0]!, manualLayout);
    expect(tip).toContain('Units 2/2 · 1 device(s)');
    expect(tip).toContain('  1× 64x800G OSFP Switch (2PSU)');

    // 2. Topo Builder compatibleGroupRackDesigns reports 1 mounted placement on Spine Rack and excludes Zero Mounted Rack:
    expect(
      compatibleGroupRackDesigns(lib, rackDesigns, 'switch-64x800g-osfp').map((x) => [x.design.id, x.count]),
    ).toEqual([
      ['leaf-rack', 1],
      ['spine-rack', 1],
    ]);

    const topoSource = [
      'schema: dc-lab/topology@1',
      'name: spine-fabric',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 2',
      '    device_type: switch-64x800g-osfp',
      '    rack_design: leaf-rack',
      '    ports:',
      '      up: [osfp/1, osfp/2, osfp/3, osfp/4]',
      '  spine:',
      '    role: spine',
      '    count: 4',
      '    device_type: switch-64x800g-osfp',
      '    rack_design: spine-rack',
      '    ports:',
      '      down: [osfp/1, osfp/2]',
      'topo:',
      '  - name: leaf-spine',
      '    from: { group: leaf, ports: up }',
      '    to:   { group: spine, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');

    const virtual = parseVirtual(topoSource);
    const hw = topoHardware(lib, virtual);
    expect(hardwareProblems(lib, virtual, hw, rackDesigns)).toEqual([]);

    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={rackDesigns}
        source={topoSource}
        virtual={virtual}
        hardware={hw}
        selection={{ kind: 'group', name: 'spine' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(inspHtml).toContain('Spine Rack (1 placement)');
    expect(inspHtml).not.toContain('Spine Rack (2 placements)');

    // 3. Binding `spine` to `zero-mounted-rack` (`0` mounted placements) flags a rack-mounted placement problem in hardwareProblems and TopoInspector:
    const badSource = topoSource.replace('rack_design: spine-rack', 'rack_design: zero-mounted-rack');
    const badVirtual = parseVirtual(badSource);
    const badHw = topoHardware(lib, badVirtual);
    expect(rackDesignProblems(lib, badVirtual, rackDesigns).map((p) => p.message)).toEqual([
      'group spine: rack_design "Zero Mounted Rack" (zero-mounted-rack) has no rack-mounted placement of 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
    ]);
    expect(hardwareProblems(lib, badVirtual, badHw, rackDesigns).map((p) => p.message)).toContain(
      'group spine: rack_design "Zero Mounted Rack" (zero-mounted-rack) has no rack-mounted placement of 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
    );
    const badInspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={rackDesigns}
        source={badSource}
        virtual={badVirtual}
        hardware={badHw}
        selection={{ kind: 'group', name: 'spine' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(badInspHtml).toContain('Zero Mounted Rack (incompatible)');

    // 4. Generate DC Layout provisions 4 Spine Racks (`4 -> 4 racks`, `0` spare slots) + 2 Leaf Racks = 6 racks & 6 switches total:
    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'spine-fabric', source: topoSource }}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('4 → 4 racks');
    expect(dialogHtml).not.toContain('4 → 2 racks');

    const syn = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns,
      lib,
      layoutId: 'spine-fabric',
      layoutName: 'spine-fabric',
    });
    expect(syn.warnings).toEqual([]);
    const spinePlan = syn.groupPlans.find((g) => g.group === 'spine')!;
    expect(spinePlan.slotsPerRack).toBe(1);
    expect(spinePlan.rackCount).toBe(4);
    expect(spinePlan.spareSlots).toBe(0);
    expect(syn.layout.assignments.filter((a) => a.designId === 'spine-rack')).toHaveLength(4);
    expect(syn.layout.assignments.filter((a) => a.designId === 'leaf-rack')).toHaveLength(2);

    const evalRes = evaluatePhysicalTopoMapping(
      lib,
      designs,
      syn.layout,
      virtual,
      syn.deviceLabels,
      syn.mapping,
    );
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.devices).toHaveLength(6);
    expect(evalRes.devices.every((d) => d.u === 1)).toBe(true);
    expect(evalRes.byGroup.get('leaf')).toHaveLength(2);
    expect(evalRes.byGroup.get('spine')).toHaveLength(4);

    const genDcBom = buildDcBom(lib, designs, syn.layout);
    expect(genDcBom.filter((l) => l.kind === 'device').map((l) => [l.item, l.qty, l.unitW * l.qty])).toEqual([
      ['64x800G OSFP Switch (2PSU)', 6, 9600],
    ]);
  });
});
