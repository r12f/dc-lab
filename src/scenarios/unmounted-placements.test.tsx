import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree, treeLines } from '../domain/bom/rack-bom-tree';
import { effectiveLengthM } from '../domain/design/cabling';
import { computeRackMetrics } from '../domain/design/metrics';
import { portItemCounts } from '../domain/design/optics';
import { firstFreePosition, isUnmountedPlacement, newPlacement, placementProblem } from '../domain/design/placement';
import type { CableRun, RackDesign } from '../domain/design/types';
import { newLayout } from '../domain/layout/factory';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { newSideElement } from '../domain/rack/side-elements';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { CableEditor } from '../features/designer/cable-editor';
import { CablesPanel } from '../features/designer/cables-panel';
import { DeviceFilterMenu } from '../features/designer/device-filter-menu';
import { RackElevation } from '../features/designer/rack-elevation';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { rackSummary } from '../features/layout/rack-summary';
import { GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { compatibleGroupRackDesigns, TopoInspector } from '../features/topo/topo-inspector';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';
import { Button } from '../ui/button';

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

function makeEditor(
  captureAddCable?: (c: Omit<CableRun, 'id'>) => void,
  captureUpdateCable?: (fn: (c: CableRun) => CableRun) => void,
): DesignEditor {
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
  const swDef = device({
    id: 'sw-64-unm',
    name: '64x800G OSFP Switch (2PSU)',
    category: 'switch',
    height: { units: 2 },
    weightKg: 28,
    power: { typicalW: 1600, maxW: 2800 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
  });
  const oneRuMgmt = device({
    id: 'sw-1u-mgmt',
    name: '48x1G Mgmt Switch',
    category: 'switch',
    height: { units: 1 },
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
  });
  const pdu3ph = device({
    id: 'pdu-3ph-unm',
    name: '0U 3-Phase PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
    ports: [portGroup({ id: 'bank-a-c19', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
  });

  it('excludes unmounted placements and manual-length unmounted cables from Rack Designer metrics, BOM, filter menu, and + Cable defaults while surfacing warnings', () => {
    const shrunkRack = rackFrame({
      id: 'acme-42u-rack',
      name: 'Acme 42U Rack',
      units: 2,
      maxLoadKg: 1000,
      sideElements: [newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1200, units: 2 })],
    });
    const threeRuRack = rackFrame({ ...shrunkRack, id: 'three-ru', units: 3 });
    const lib = library({ racks: [shrunkRack, threeRuRack], devices: [swDef, oneRuMgmt, pdu3ph] });

    const sw1 = newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    const sw2 = newPlacement('sw2', swDef.id, 'SW2', { kind: 'rack', position: 3, face: 'front' });
    const pdu2 = newPlacement('pdu2', pdu3ph.id, 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 });
    const spineRack = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      abbr: 'SPN',
      templateId: shrunkRack.id,
      placements: [sw1, sw2, pdu2],
      cables: [
        {
          id: 'c-unmounted-manual',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
          route: 'left',
          lengthM: 2,
          quantity: 1,
        },
      ],
    });

    expect(spineRack.placements.map((p) => [p.label, isUnmountedPlacement(lib, spineRack, p)])).toEqual([
      ['SW1', false],
      ['SW2', true],
      ['PDU2', true],
    ]);

    expect(effectiveLengthM(lib, spineRack, spineRack.cables[0]!)).toBe(0);
    const sw1WithPortCable = { ...sw1, groupSettings: { osfp: { cableId: 'aec-800g' } } };
    expect(
      portItemCounts(lib, swDef, sw1WithPortCable, { ...spineRack, placements: [sw1WithPortCable, sw2, pdu2] }).cablePlugs.get(
        'aec-800g',
      ),
    ).toBe(64);

    const straddlingDesign = rackDesign({
      id: 'straddle',
      templateId: shrunkRack.id,
      placements: [sw1, newPlacement('sw-straddle', swDef.id, 'SW2', { kind: 'rack', position: 2, face: 'front' })],
    });
    expect(placementProblem(lib, straddlingDesign, swDef, sw1.mount, sw1.id)).toBeUndefined();
    const onlyUnmountedAtU2 = rackDesign({
      id: 'u2-free',
      templateId: shrunkRack.id,
      placements: [newPlacement('sw-unm', swDef.id, 'SW1', { kind: 'rack', position: 2, face: 'front' })],
    });
    expect(firstFreePosition(lib, onlyUnmountedAtU2, oneRuMgmt)).toBe(1);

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

    const flatBom = buildRackBom(lib, spineRack);
    const treeBom = buildRackBomTree(lib, spineRack)!;
    expect(treeLines(treeBom).map((l) => [l.kind, l.item, l.qty])).toEqual(flatBom.map((l) => [l.kind, l.item, l.qty]));
    expect(flatBom.filter((l) => l.kind === 'device').map((l) => [l.item, l.qty, l.notes])).toEqual([
      ['64x800G OSFP Switch (2PSU)', 1, ['SW1']],
    ]);
    expect(flatBom.filter((l) => l.kind === 'cable')).toEqual([]);

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={spineRack} />);
    expect(summaryHtml).toContain('2 / 2');
    expect(summaryHtml).toContain('28 / 1000 kg');
    expect(summaryHtml).toContain('SW2: Does not fit (units 3-4 of 2)');

    const overlapMounted = rackDesign({
      id: 'ov',
      templateId: threeRuRack.id,
      placements: [
        newPlacement('a', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', swDef.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    expect(renderToStaticMarkup(<RackSummaryPanel lib={lib} design={overlapMounted} />)).toMatch(
      /class="stat warn"[^>]*><div class="stat-label">Units<\/div><div class="stat-value">4 \/ 3<\/div>/,
    );

    const filterHtml = renderToStaticMarkup(
      <DeviceFilterMenu
        lib={lib}
        design={spineRack}
        filter={{ hiddenDevices: new Set(), hiddenCables: new Set() }}
        onChange={() => {}}
      />,
    );
    expect(filterHtml).toContain('Devices 1/1');

    const pdu1 = newPlacement('pdu1', pdu3ph.id, 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 });
    const unmountedFirstDesign = rackDesign({ id: 'unm-first', templateId: shrunkRack.id, placements: [sw2, sw1, pdu1] });
    let addedCable: Omit<CableRun, 'id'> | undefined;
    const addBtn = findButtons(
      CablesPanel({
        lib,
        design: unmountedFirstDesign,
        editor: makeEditor((c) => {
          addedCable = c;
        }),
        startPlacementId: 'sw2',
        onSelect: () => {},
      }),
    )[0]!;
    expect(addBtn.props.disabled).toBe(false);
    addBtn.props.onClick?.();
    expect(addedCable?.from).toEqual([{ placementId: 'sw1', portRef: '' }]);
    expect(addedCable?.to).toEqual([{ placementId: 'pdu1', portRef: '' }]);

    const zeroMountedDesign = rackDesign({ id: 'zero-mounted', templateId: shrunkRack.id, placements: [sw2, pdu2] });
    expect(
      findButtons(CablesPanel({ lib, design: zeroMountedDesign, editor: makeEditor(), onSelect: () => {} }))[0]!.props.disabled,
    ).toBe(true);

    const breakoutRun: CableRun = {
      id: 'c-brk',
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    let updatedRun: CableRun | undefined;
    const editor = makeEditor(undefined, (fn) => {
      updatedRun = fn(breakoutRun);
    });
    expect(renderToStaticMarkup(<CableEditor lib={lib} design={unmountedFirstDesign} editor={editor} c={breakoutRun} />)).toContain(
      '+ B connector (1/2)',
    );
    const addBConn = findButtons(CableEditor({ lib, design: unmountedFirstDesign, editor, c: breakoutRun })).find((b) =>
      String(b.props.children).startsWith('+ B connector'),
    );
    addBConn?.props.onClick?.();
    expect(updatedRun?.to[1]?.placementId).toBe('sw1');
  });

  it('excludes unmounted placements from DC Layout metrics/BOM/tooltips and Topo Builder compatibility, validation, and Generate Layout', () => {
    const acme2Ru = rackFrame({ id: 'acme-2u-rack', name: 'Acme 2U Rack', units: 2 });
    const acme1Ru = rackFrame({ id: 'acme-1u-rack', name: 'Acme 1U Rack', units: 1 });
    const net42 = rackFrame({ id: 'net-42-rack', units: 42 });
    const lib = library({ racks: [acme2Ru, acme1Ru, net42], devices: [swDef] });

    const spineRack: RackDesign = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      abbr: 'SPN',
      templateId: acme2Ru.id,
      placements: [
        newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swDef.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
    });
    const leafRack: RackDesign = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      abbr: 'LF',
      templateId: net42.id,
      placements: [newPlacement('lf1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const zeroMountedRack: RackDesign = rackDesign({
      id: 'zero-mounted-rack',
      name: 'Zero Mounted Rack',
      abbr: 'ZMR',
      templateId: acme1Ru.id,
      placements: [newPlacement('zm1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [leafRack, spineRack, zeroMountedRack];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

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
    expect(
      buildDcBom(lib, designs, manualLayout)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.item, l.qty, l.unitW * l.qty]),
    ).toEqual([['64x800G OSFP Switch (2PSU)', 2, 3200]]);
    const tip = rackSummary(lib, designs, manualLayout.assignments[0]!, manualLayout);
    expect(tip).toContain('Units 2/2 · 1 device(s)');
    expect(tip).toContain('  1× 64x800G OSFP Switch (2PSU)');

    expect(compatibleGroupRackDesigns(lib, rackDesigns, swDef.id).map((x) => [x.design.id, x.count])).toEqual([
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
      `    device_type: ${swDef.id}`,
      '    rack_design: leaf-rack',
      '    ports:',
      '      up: [osfp/1, osfp/2, osfp/3, osfp/4]',
      '  spine:',
      '    role: spine',
      '    count: 4',
      `    device_type: ${swDef.id}`,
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

    const badSource = topoSource.replace('rack_design: spine-rack', 'rack_design: zero-mounted-rack');
    const badVirtual = parseVirtual(badSource);
    const badHw = topoHardware(lib, badVirtual);
    const expectedMsg = `group spine: rack_design "Zero Mounted Rack" (zero-mounted-rack) has no rack-mounted placement of 64x800G OSFP Switch (2PSU) (${swDef.id})`;
    expect(rackDesignProblems(lib, badVirtual, rackDesigns).map((p) => p.message)).toEqual([expectedMsg]);
    expect(hardwareProblems(lib, badVirtual, badHw, rackDesigns).map((p) => p.message)).toContain(expectedMsg);
    expect(
      renderToStaticMarkup(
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
      ),
    ).toContain('Zero Mounted Rack (incompatible)');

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
    expect([spinePlan.slotsPerRack, spinePlan.rackCount, spinePlan.spareSlots]).toEqual([1, 4, 0]);
    expect(syn.layout.assignments.filter((a) => a.designId === 'spine-rack')).toHaveLength(4);
    expect(syn.layout.assignments.filter((a) => a.designId === 'leaf-rack')).toHaveLength(2);

    const evalRes = evaluatePhysicalTopoMapping(lib, designs, syn.layout, virtual, syn.deviceLabels, syn.mapping);
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.devices).toHaveLength(6);
    expect(evalRes.devices.every((d) => d.u === 1)).toBe(true);
    expect(evalRes.byGroup.get('leaf')).toHaveLength(2);
    expect(evalRes.byGroup.get('spine')).toHaveLength(4);

    expect(
      buildDcBom(lib, designs, syn.layout)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.item, l.qty, l.unitW * l.qty]),
    ).toEqual([['64x800G OSFP Switch (2PSU)', 6, 9600]]);
  });
});
