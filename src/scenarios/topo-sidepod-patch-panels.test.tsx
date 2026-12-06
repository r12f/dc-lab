import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isUnmountedPlacement, mountedUnitPosition, newPlacement } from '../domain/design/placement';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { setGroupField, setPhysicalTopoSections } from '../domain/topo/edit';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { compatibleGroupRackDesigns, TopoInspector } from '../features/topo/topo-inspector';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';

function makeSidepodPanel() {
  return device({
    id: 'spp-2u',
    name: '2RU Sidepod Panel',
    category: 'sidepod-patch-panel',
    height: { units: 2 },
    depthMm: 150,
    weightKg: 3,
    ports: [
      portGroup({
        id: 'mpo',
        label: 'MPO',
        formFactor: 'MPO-12',
        speedGbps: 0,
        lanes: 4,
        count: 12,
        rows: 2,
        cableGender: 'female',
      }),
    ],
  });
}

function makeLeafSwitch() {
  return device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
}

function makeSpineSwitch() {
  return device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', heatSink: 'IHS', count: 64, speedGbps: 800, lanes: 8 })],
  });
}

function makeVerticalPdu() {
  return device({
    id: 'pdu-0u',
    name: '0U 3-Phase PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34600 },
  });
}

describe('sidepod patch panels across Topo Builder, layout synthesis, and physical mapping', () => {
  it('maps mounted sidepod-patch-panel placements in Auto and pinned modes across Inspector, GenerateLayoutDialog, synthesis, and DC BOM', () => {
    const panel = makeSidepodPanel();
    const leafSw = makeLeafSwitch();
    const pdu = makeVerticalPdu();
    const twoSlotRack = rackFrame({
      id: 'network-48ru-sidepod-2slots',
      name: 'Network Rack 48RU (2-Slot Sidepod)',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 100,
          depthMm: 600,
          weightKg: 10,
          faces: 'front',
          accepts: ['sidepod-patch-panel'],
          slots: [
            { position: 3, units: 2 },
            { position: 1, units: 2 },
          ],
        },
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 60,
          depthMm: 600,
          weightKg: 5,
          faces: 'rear',
          accepts: ['pdu'],
          slots: [{ position: 1, units: 48 }],
        },
      ],
    });
    const lib = library({ devices: [panel, leafSw, pdu], racks: [twoSlotRack] });

    const leafSwitchRack = rackDesign({
      id: 'leaf-switch-rack',
      name: 'Leaf Switch Rack',
      templateId: twoSlotRack.id,
      abbr: 'LSR',
      placements: [
        newPlacement('sw1', leafSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('spp1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', panel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 2 }),
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const rackDesigns = [leafSwitchRack];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    expect(
      leafSwitchRack.placements.map((p) => [p.label, isUnmountedPlacement(lib, leafSwitchRack, p), mountedUnitPosition(lib, leafSwitchRack, p)]),
    ).toEqual([
      ['SW1', false, 1],
      ['SPP1', false, 3],
      ['SPP2', false, 1],
      ['PDU1', false, 1],
    ]);

    expect(compatibleGroupRackDesigns(lib, rackDesigns, panel.id)).toEqual([{ design: leafSwitchRack, count: 2 }]);
    expect(compatibleGroupRackDesigns(lib, rackDesigns, leafSw.id)).toEqual([{ design: leafSwitchRack, count: 1 }]);
    expect(compatibleGroupRackDesigns(lib, rackDesigns, undefined)).toEqual([{ design: leafSwitchRack, count: 3 }]);

    const autoSource = [
      'schema: dc-lab/topology@1',
      'name: leaf-sidepod-fabric',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 4',
      `    device_type: ${leafSw.id}`,
      '    ports:',
      '      patch:',
      '        ports: qsfpdd{1-24}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  spp:',
      '    role: patch',
      '    count: 8',
      `    device_type: ${panel.id}`,
      '    ports:',
      '      front: mpo{1-12}',
      '',
      'topo:',
      '  - name: t0-to-sidepod',
      '    from: { group: t0, ports: patch }',
      '    to: { group: spp, ports: front }',
      '    pattern: { type: round-robin, per_pair: 12 }',
      '    cable: mpo12-smf',
      '',
    ].join('\n');

    const autoVirtual = parseVirtual(autoSource);
    const autoHw = topoHardware(lib, autoVirtual);
    expect(autoVirtual.problems).toEqual([]);
    expect(hardwareProblems(lib, autoVirtual, autoHw, rackDesigns)).toEqual([]);

    const autoInspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={rackDesigns}
        source={autoSource}
        virtual={autoVirtual}
        hardware={autoHw}
        selection={{ kind: 'group', name: 'spp' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(autoInspHtml).toContain('Leaf Switch Rack (2 placements)');
    expect(autoInspHtml).not.toContain('Leaf Switch Rack (incompatible)');

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'leaf-sidepod-fabric', source: autoSource }}
        virtual={autoVirtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).not.toContain('Unmapped (no matching rack design)');
    expect(dialogHtml).not.toContain('no Rack Design contains rack-mounted');
    expect(dialogHtml).toContain('Shared (t0 + spp)');
    expect(dialogHtml).toContain('4 → 4 racks');
    expect(dialogHtml).toContain('8 → 4 racks');

    const synAuto = synthesizeDcLayoutFromTopo({
      topo: autoVirtual,
      rackDesigns,
      lib,
      layoutId: 'leaf-sidepod-fabric',
      layoutName: 'leaf-sidepod-fabric',
    });
    expect(synAuto.problems).toEqual([]);
    expect(synAuto.warnings).toEqual([]);
    expect(synAuto.layout.assignments).toHaveLength(4);
    expect(
      synAuto.groupPlans.map((g) => ({
        group: g.group,
        designId: g.designId,
        sharedDesign: g.sharedDesign,
        coLocatedGroups: g.coLocatedGroups,
        slotsPerRack: g.slotsPerRack,
        rackCount: g.rackCount,
        spareSlots: g.spareSlots,
      })),
    ).toEqual([
      {
        group: 't0',
        designId: 'leaf-switch-rack',
        sharedDesign: true,
        coLocatedGroups: ['t0', 'spp'],
        slotsPerRack: 1,
        rackCount: 4,
        spareSlots: 0,
      },
      {
        group: 'spp',
        designId: 'leaf-switch-rack',
        sharedDesign: true,
        coLocatedGroups: ['t0', 'spp'],
        slotsPerRack: 2,
        rackCount: 4,
        spareSlots: 0,
      },
    ]);
    expect(synAuto.cableStats.inRackCables + synAuto.cableStats.crossRackCables).toBe(48);

    const writtenAuto = setPhysicalTopoSections(autoSource, {
      deviceLabels: synAuto.deviceLabels,
      mapping: synAuto.mapping,
    });
    expect(parseVirtual(writtenAuto).problems).toEqual([]);

    const evalAuto = evaluatePhysicalTopoMapping(
      lib,
      designs,
      synAuto.layout,
      autoVirtual,
      synAuto.deviceLabels,
      synAuto.mapping,
    );
    expect(evalAuto.problems).toEqual([]);
    expect(evalAuto.byGroup.get('t0')).toHaveLength(4);
    expect(evalAuto.byGroup.get('spp')?.map((m) => m.device.u)).toEqual([3, 1, 3, 1, 3, 1, 3, 1]);

    let pinnedSource = setGroupField(autoSource, 't0', ['rack_design'], 'leaf-switch-rack');
    pinnedSource = setGroupField(pinnedSource, 'spp', ['rack_design'], 'leaf-switch-rack');
    const pinnedVirtual = parseVirtual(pinnedSource);
    const pinnedHw = topoHardware(lib, pinnedVirtual);
    expect(rackDesignProblems(lib, pinnedVirtual, rackDesigns)).toEqual([]);
    expect(hardwareProblems(lib, pinnedVirtual, pinnedHw, rackDesigns)).toEqual([]);

    const sppToT0Source = pinnedSource
      .replace('from: { group: t0, ports: patch }', 'from: { group: spp, ports: front }')
      .replace('to: { group: spp, ports: front }', 'to: { group: t0, ports: patch }');
    const synSppToT0 = synthesizeDcLayoutFromTopo({
      topo: parseVirtual(sppToT0Source),
      rackDesigns,
      lib,
    });
    expect(synSppToT0.problems).toEqual([]);
    expect(synSppToT0.warnings).toEqual([]);
    expect(synSppToT0.cableStats.inRackCables).toBe(24);
    expect(synSppToT0.cableStats.crossRackCables).toBe(72);

    const inRackMeshSource = [
      'schema: dc-lab/topology@1',
      'name: leaf-sidepod-inrack',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 4',
      `    device_type: ${leafSw.id}`,
      '    rack_design: leaf-switch-rack',
      '    partitions:',
      '      - { key: rack, count: 4 }',
      '    ports:',
      '      patch: { ports: "qsfpdd{1-24}", optic: qsfpdd-400g-dr4 }',
      '  spp:',
      '    role: patch',
      '    count: 8',
      `    device_type: ${panel.id}`,
      '    rack_design: leaf-switch-rack',
      '    partitions:',
      '      - { key: rack, count: 4 }',
      '    ports:',
      '      front: mpo{1-12}',
      'topo:',
      '  - name: t0-to-sidepod',
      '    from: { group: t0, key: "${rack}", ports: patch }',
      '    to:   { group: spp, key: "${rack}", ports: front }',
      '    pattern: { type: mesh, per_pair: 12 }',
      '    cable: mpo12-smf',
      '',
    ].join('\n');
    const meshVirtual = parseVirtual(inRackMeshSource);
    expect(hardwareProblems(lib, meshVirtual, topoHardware(lib, meshVirtual), rackDesigns)).toEqual([]);
    const synMesh = synthesizeDcLayoutFromTopo({ topo: meshVirtual, rackDesigns, lib });
    expect(synMesh.problems).toEqual([]);
    expect(synMesh.warnings).toEqual([]);
    expect(synMesh.layout.assignments).toHaveLength(4);
    expect(synMesh.cableStats.inRackCables).toBe(96);
    expect(synMesh.cableStats.crossRackCables).toBe(0);

    const evalMesh = evaluatePhysicalTopoMapping(
      lib,
      designs,
      synMesh.layout,
      meshVirtual,
      synMesh.deviceLabels,
      synMesh.mapping,
    );
    expect(evalMesh.problems).toEqual([]);
    expect(evalMesh.byGroup.get('t0')).toHaveLength(4);
    expect(evalMesh.byGroup.get('spp')).toHaveLength(8);

    expect(computeDcMetrics(lib, designs, synMesh.layout).warnings).toEqual([]);
    expect(
      buildDcBom(lib, designs, synMesh.layout)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.item, l.qty]),
    ).toEqual([
      ['0U 3-Phase PDU', 4],
      ['2RU Sidepod Panel', 8],
      ['32x400G QSFP-DD Switch', 4],
    ]);
  });

  it('disambiguates same-RU left/right sidepod placements across partial racks, sub-rack partitions, co-located groups, multi-design Auto matching, and untyped role: patch', () => {
    const panel = makeSidepodPanel();
    const leafSw = makeLeafSwitch();
    const spineSw = makeSpineSwitch();
    const lib = library({ devices: [panel, leafSw, spineSw] });

    const dualSidepodLeafRack = rackDesign({
      id: 'leaf-sidepod-rack',
      name: 'Leaf Sidepod Rack',
      templateId: 'network-48ru-600-sidepods',
      abbr: 'LSR',
      placements: [
        newPlacement('sw1', leafSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('spp-r', panel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('spp-l', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      ],
    });
    const unusedSpineSidepodRack = rackDesign({
      id: 'spine-sidepod-rack',
      name: 'Spine Sidepod Rack',
      templateId: 'network-48ru-600-sidepods',
      abbr: 'SSR',
      placements: [
        newPlacement('sp1', spineSw.id, 'SP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sp-spp-l', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('sp-spp-r', panel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
      ],
    });
    const rackDesigns = [unusedSpineSidepodRack, dualSidepodLeafRack];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    const oddCountTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: odd-sidepod-count',
        'device_set_groups:',
        '  t0:',
        '    role: tor',
        '    count: 4',
        `    device_type: ${leafSw.id}`,
        '    ports: { patch: { ports: "qsfpdd{1-21}", optic: qsfpdd-400g-dr4 } }',
        '  spp:',
        '    role: patch',
        '    count: 7',
        `    device_type: ${panel.id}`,
        '    ports: { front: mpo{1-12} }',
        'topo:',
        '  - name: t0-spp',
        '    from: { group: t0, ports: patch }',
        '    to:   { group: spp, ports: front }',
        '    pattern: { type: round-robin, per_pair: 3 }',
        '    cable: mpo12-smf',
      ].join('\n'),
    );
    const synOdd = synthesizeDcLayoutFromTopo({ topo: oddCountTopo, rackDesigns, lib });
    expect(synOdd.problems).toEqual([]);
    expect(synOdd.layout.assignments).toHaveLength(4);
    expect(synOdd.layout.assignments.every((a) => a.designId === 'leaf-sidepod-rack')).toBe(true);
    expect(synOdd.groupPlans.find((g) => g.group === 'spp')).toMatchObject({
      designId: 'leaf-sidepod-rack',
      sharedDesign: true,
      rackCount: 4,
      spareSlots: 1,
    });
    const evalOdd = evaluatePhysicalTopoMapping(lib, designs, synOdd.layout, oddCountTopo, synOdd.deviceLabels, synOdd.mapping);
    expect(evalOdd.problems).toEqual([]);
    expect(evalOdd.byGroup.get('spp')).toHaveLength(7);
    expect(evalOdd.byGroup.get('spp')![6]!.device.mount).toBe('sidepod-l/1');

    const subRackPartTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: sub-rack-sidepod-panels',
        'device_set_groups:',
        '  spp:',
        '    role: patch',
        '    count: 8',
        `    device_type: ${panel.id}`,
        '    rack_design: leaf-sidepod-rack',
        '    partitions:',
        '      - { key: su, count: 2 }',
        '      - { key: panel, count: 8 }',
        '    ports: { front: mpo{1-12} }',
        'topo: []',
      ].join('\n'),
    );
    const synPart = synthesizeDcLayoutFromTopo({ topo: subRackPartTopo, rackDesigns, lib });
    expect(synPart.problems).toEqual([]);
    expect(synPart.layout.assignments).toHaveLength(4);
    const evalPart = evaluatePhysicalTopoMapping(lib, designs, synPart.layout, subRackPartTopo, synPart.deviceLabels, synPart.mapping);
    expect(evalPart.problems).toEqual([]);
    expect(evalPart.byGroup.get('spp')?.map((m) => [m.keys.su, m.keys.panel, m.device.mount])).toEqual([
      ['1', '1', 'sidepod-l/1'],
      ['1', '2', 'sidepod-r/1'],
      ['1', '3', 'sidepod-l/1'],
      ['1', '4', 'sidepod-r/1'],
      ['2', '5', 'sidepod-l/1'],
      ['2', '6', 'sidepod-r/1'],
      ['2', '7', 'sidepod-l/1'],
      ['2', '8', 'sidepod-r/1'],
    ]);

    const dualGroupsTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: dual-sidepod-groups',
        'device_set_groups:',
        '  spp_west:',
        '    role: patch',
        '    count: 4',
        `    device_type: ${panel.id}`,
        '    rack_design: leaf-sidepod-rack',
        '    ports: { front: mpo{1-12} }',
        '  spp_east:',
        '    role: patch',
        '    count: 4',
        `    device_type: ${panel.id}`,
        '    rack_design: leaf-sidepod-rack',
        '    ports: { front: mpo{1-12} }',
        'topo: []',
      ].join('\n'),
    );
    const synDual = synthesizeDcLayoutFromTopo({ topo: dualGroupsTopo, rackDesigns, lib });
    expect(synDual.problems).toEqual([]);
    expect(synDual.warnings).toEqual([]);
    expect(synDual.layout.assignments).toHaveLength(4);
    const evalDual = evaluatePhysicalTopoMapping(lib, designs, synDual.layout, dualGroupsTopo, synDual.deviceLabels, synDual.mapping);
    expect(evalDual.problems).toEqual([]);
    expect(evalDual.byGroup.get('spp_west')?.map((m) => m.device.mount)).toEqual([
      'sidepod-l/1',
      'sidepod-l/1',
      'sidepod-l/1',
      'sidepod-l/1',
    ]);
    expect(evalDual.byGroup.get('spp_east')?.map((m) => m.device.mount)).toEqual([
      'sidepod-r/1',
      'sidepod-r/1',
      'sidepod-r/1',
      'sidepod-r/1',
    ]);

    const validSidepodOnlyDesign = rackDesign({
      id: 'valid-spp-rack',
      name: 'Valid Sidepod Rack',
      templateId: 'network-48ru-600-sidepods',
      abbr: 'VSP',
      placements: [newPlacement('spp1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 })],
    });
    const roleOnlyTopo = parseVirtual(`device_set_groups:\n  spp: { role: patch, count: 1, ports: { front: mpo1 } }\n`);
    const manualLayout = synthesizeDcLayoutFromTopo({
      topo: parseVirtual(`device_set_groups:\n  spp: { role: patch, count: 1, device_type: ${panel.id}, ports: { front: mpo1 } }\n`),
      rackDesigns: [validSidepodOnlyDesign],
      lib,
    });
    const roleEval = evaluatePhysicalTopoMapping(
      lib,
      (id) => (id === validSidepodOnlyDesign.id ? validSidepodOnlyDesign : undefined),
      manualLayout.layout,
      roleOnlyTopo,
      manualLayout.deviceLabels,
      manualLayout.mapping,
    );
    expect(roleEval.problems).toEqual([]);
    expect(roleEval.byGroup.get('spp')).toHaveLength(1);
  });
});
