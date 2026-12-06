import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import type { RackTemplate } from '../rack/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { isUnmountedPlacement, mountedUnitPosition, newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { setGroupField, setPhysicalTopoSections } from '../topo/edit';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { compatibleGroupRackDesigns, TopoInspector } from '../../features/topo/topo-inspector';
import { GenerateLayoutDialog } from '../../features/topo/generate-layout-dialog';

const acmeSidepodPanel: DeviceDefinition = {
  id: 'new-patch-panel',
  name: 'Acme 2RU Sidepod Panel',
  category: 'sidepod-patch-panel',
  height: { units: 2, system: 'RU' },
  depthMm: 150,
  weightKg: 3,
  power: { typicalW: 0, maxW: 0 },
  breakoutProfiles: [],
  ports: [
    {
      id: 'mpo',
      label: 'MPO',
      role: 'data',
      formFactor: 'MPO-12',
      speedGbps: 0,
      lanes: 4,
      count: 12,
      face: 'front',
      rows: 2,
      breakoutModes: [],
      cableGender: 'female',
    },
  ],
};

function makeTwoSlotLeftSidepodRack(): RackTemplate {
  const base = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
  return {
    ...structuredClone(base),
    id: 'network-48ru-sidepod-2slots',
    name: 'Network Rack 48RU (2-Slot Sidepod)',
    sideElements: base.sideElements.map((el) =>
      el.id === 'sidepod-l'
        ? {
            ...el,
            slots: [
              { position: 3, units: 2 },
              { position: 1, units: 2 },
            ],
          }
        : el,
    ),
  };
}

describe('Sidepod patch panels across Topo Builder compatibility, validation, layout synthesis, and physical mapping', () => {
  it('recognizes mounted sidepod-patch-panel placements in TopoInspector, rackDesignProblems, and GenerateLayoutDialog (both Auto and pinned rack_design)', () => {
    const twoSlotRack = makeTwoSlotLeftSidepodRack();
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [acmeSidepodPanel],
      racks: [twoSlotRack],
    });

    // 1. Leaf Switch Rack with 2 sidepod panels in distinct RU slots (SP-L RU3-4 and RU1-2), 1 leaf switch (RU1), and 1 0U PDU:
    const leafSwitchRack: RackDesign = {
      ...newDesign('new-rack-design', 'Leaf Switch Rack', twoSlotRack.id, 'LSR'),
      placements: [
        newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('spp1', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 2 }),
        newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    };
    const rackDesigns = [leafSwitchRack];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    expect(leafSwitchRack.placements.map((p) => [p.label, isUnmountedPlacement(lib, leafSwitchRack, p), mountedUnitPosition(lib, leafSwitchRack, p)])).toEqual([
      ['SW1', false, 1],
      ['SPP1', false, 3],
      ['SPP2', false, 1],
      ['PDU1', false, 1],
    ]);

    // `compatibleGroupRackDesigns` counts 2 mounted sidepod panels, 1 switch, and 3 total topo-eligible devices (excluding 0U PDU):
    expect(compatibleGroupRackDesigns(lib, rackDesigns, acmeSidepodPanel.id)).toEqual([
      { design: leafSwitchRack, count: 2 },
    ]);
    expect(compatibleGroupRackDesigns(lib, rackDesigns, 'switch-32x400g-qsfpdd')).toEqual([
      { design: leafSwitchRack, count: 1 },
    ]);
    expect(compatibleGroupRackDesigns(lib, rackDesigns, undefined)).toEqual([
      { design: leafSwitchRack, count: 3 },
    ]);

    const autoSource = [
      'schema: dc-lab/topology@1',
      'name: leaf-sidepod-fabric',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 4',
      '    device_type: switch-32x400g-qsfpdd',
      '    ports:',
      '      patch:',
      '        ports: qsfpdd{1-24}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  spp:',
      '    role: patch',
      '    count: 8',
      '    device_type: new-patch-panel',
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

    // `TopoInspector` lists `Leaf Switch Rack (2 placements)` without `(incompatible)` on `spp`:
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

    // `GenerateLayoutDialog` in `Auto` mode maps both `t0` and `spp` onto 4 shared `Leaf Switch Rack` racks with 0 warnings:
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
        designId: 'new-rack-design',
        sharedDesign: true,
        coLocatedGroups: ['t0', 'spp'],
        slotsPerRack: 1,
        rackCount: 4,
        spareSlots: 0,
      },
      {
        group: 'spp',
        designId: 'new-rack-design',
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

    // Explicit `rack_design: new-rack-design` on both `t0` and `spp` also reports 0 problems and compiles 96 in-rack cables when keyed per rack:
    let pinnedSource = setGroupField(autoSource, 't0', ['rack_design'], 'new-rack-design');
    pinnedSource = setGroupField(pinnedSource, 'spp', ['rack_design'], 'new-rack-design');
    const pinnedVirtual = parseVirtual(pinnedSource);
    const pinnedHw = topoHardware(lib, pinnedVirtual);
    expect(rackDesignProblems(lib, pinnedVirtual, rackDesigns)).toEqual([]);
    expect(hardwareProblems(lib, pinnedVirtual, pinnedHw, rackDesigns)).toEqual([]);

    const pinnedInspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={rackDesigns}
        source={pinnedSource}
        virtual={pinnedVirtual}
        hardware={pinnedHw}
        selection={{ kind: 'group', name: 'spp' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(pinnedInspHtml).toContain('Leaf Switch Rack (2 placements)');
    expect(pinnedInspHtml).not.toContain('(incompatible)');

    // Reverse `round-robin` (`from: spp` 8 -> `to: t0` 4, `per_pair: 12`) expands to 96 total cables (24 in-rack + 72 cross-rack):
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

    // Rack-local mesh (`1 t0 × 2 spp × 12 per_pair × 4 racks = 96 in-rack cables, 0 cross-rack cables`):
    const inRackMeshSource = [
      'schema: dc-lab/topology@1',
      'name: leaf-sidepod-inrack',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 4',
      '    device_type: switch-32x400g-qsfpdd',
      '    rack_design: new-rack-design',
      '    partitions:',
      '      - { key: rack, count: 4 }',
      '    ports:',
      '      patch: { ports: "qsfpdd{1-24}", optic: qsfpdd-400g-dr4 }',
      '  spp:',
      '    role: patch',
      '    count: 8',
      '    device_type: new-patch-panel',
      '    rack_design: new-rack-design',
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
      ['0U 3-Phase PDU 34.6kW 415V 60A', 4],
      ['32x400G QSFP-DD Switch', 4],
      ['Acme 2RU Sidepod Panel', 8],
    ]);
  });

  it('disambiguates same-RU left/right sidepod placements across partial racks, sub-rack partitions, co-located groups, and multi-design Auto matching', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [acmeSidepodPanel],
    });

    // Built-in `network-48ru-600-sidepods`: SPP1 in `sidepod-l` slot 1 and SPP2 in `sidepod-r` slot 1 both sit at RU 47-48 (`u = 47`).
    // Push SPP2 (`sidepod-r`) before SPP1 (`sidepod-l`) to verify canonical intra-rack ordering (`sidepod-l` before `sidepod-r`).
    const dualSidepodLeafRack: RackDesign = {
      ...newDesign('leaf-sidepod-rack', 'Leaf Sidepod Rack', 'network-48ru-600-sidepods', 'LSR'),
      placements: [
        newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('spp-r', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('spp-l', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      ],
    };
    const unusedSpineSidepodRack: RackDesign = {
      ...newDesign('spine-sidepod-rack', 'Spine Sidepod Rack', 'network-48ru-600-sidepods', 'SSR'),
      placements: [
        newPlacement('sp1', 'switch-64x800g-osfp', 'SP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sp-spp-l', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('sp-spp-r', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
      ],
    };
    const rackDesigns = [unusedSpineSidepodRack, dualSidepodLeafRack];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    // 1. Multi-design `Auto` co-locates `spp` onto its linked `t0` neighbor's `Leaf Sidepod Rack` (`4` racks, not `8`)
    //    and maps an odd `count: 7` (`1` spare sidepod slot on the 4th rack) without collision at `u = 47`:
    const oddCountTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: odd-sidepod-count',
        'device_set_groups:',
        '  t0:',
        '    role: tor',
        '    count: 4',
        '    device_type: switch-32x400g-qsfpdd',
        '    ports: { patch: { ports: "qsfpdd{1-21}", optic: qsfpdd-400g-dr4 } }',
        '  spp:',
        '    role: patch',
        '    count: 7',
        '    device_type: new-patch-panel',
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
    const evalOdd = evaluatePhysicalTopoMapping(
      lib,
      designs,
      synOdd.layout,
      oddCountTopo,
      synOdd.deviceLabels,
      synOdd.mapping,
    );
    expect(evalOdd.problems).toEqual([]);
    expect(evalOdd.byGroup.get('spp')).toHaveLength(7);
    expect(evalOdd.byGroup.get('spp')![6]!.device.mount).toBe('sidepod-l/1');

    // 2. Sub-rack flat partition (`su: 2` + `panel: 8` of 1 panel each across 4 racks) separates `sidepod-l/1` and `sidepod-r/1` at `u = 47`:
    const subRackPartTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: sub-rack-sidepod-panels',
        'device_set_groups:',
        '  spp:',
        '    role: patch',
        '    count: 8',
        '    device_type: new-patch-panel',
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
    const evalPart = evaluatePhysicalTopoMapping(
      lib,
      designs,
      synPart.layout,
      subRackPartTopo,
      synPart.deviceLabels,
      synPart.mapping,
    );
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

    // 3. Two co-located `sidepod-patch-panel` groups (`spp_west` and `spp_east`) sharing `leaf-sidepod-rack` split `sidepod-l/1` and `sidepod-r/1` cleanly:
    const dualGroupsTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: dual-sidepod-groups',
        'device_set_groups:',
        '  spp_west:',
        '    role: patch',
        '    count: 4',
        '    device_type: new-patch-panel',
        '    rack_design: leaf-sidepod-rack',
        '    ports: { front: mpo{1-12} }',
        '  spp_east:',
        '    role: patch',
        '    count: 4',
        '    device_type: new-patch-panel',
        '    rack_design: leaf-sidepod-rack',
        '    ports: { front: mpo{1-12} }',
        'topo: []',
      ].join('\n'),
    );
    const synDual = synthesizeDcLayoutFromTopo({ topo: dualGroupsTopo, rackDesigns, lib });
    expect(synDual.problems).toEqual([]);
    expect(synDual.warnings).toEqual([]);
    expect(synDual.layout.assignments).toHaveLength(4);
    const evalDual = evaluatePhysicalTopoMapping(
      lib,
      designs,
      synDual.layout,
      dualGroupsTopo,
      synDual.deviceLabels,
      synDual.mapping,
    );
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
  });

  it('continues rejecting unmounted side/rail placements and PDU-only racks while matching role: patch without device_type', () => {
    const base = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const shortSlotRack: RackTemplate = {
      ...structuredClone(base),
      id: 'short-sidepod-rack',
      name: 'Short Sidepod Rack',
      sideElements: base.sideElements.map((el) =>
        el.id.startsWith('sidepod') ? { ...el, slots: [{ position: 48, units: 1 }] } : el,
      ),
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [acmeSidepodPanel],
      racks: [shortSlotRack],
    });

    // Unmounted placements: sidepod panel on rack rails (`sideOnly`), in a 1RU slot (`Too tall`), or in PDU bay (`accepts: ['pdu']`):
    const unmountedSidepodDesign: RackDesign = {
      ...newDesign('unmounted-spp-rack', 'Unmounted Sidepod Rack', shortSlotRack.id, 'USP'),
      placements: [
        newPlacement('on-rails', acmeSidepodPanel.id, 'SPP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('too-tall', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('in-pdu-bay', acmeSidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-ok', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    };
    const validSidepodOnlyDesign: RackDesign = {
      ...newDesign('valid-spp-rack', 'Valid Sidepod Rack', base.id, 'VSP'),
      placements: [
        newPlacement('spp1', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      ],
    };
    const rackDesigns = [unmountedSidepodDesign, validSidepodOnlyDesign];
    const designs = (id: string) => rackDesigns.find((d) => d.id === id);

    expect(compatibleGroupRackDesigns(lib, rackDesigns, acmeSidepodPanel.id)).toEqual([
      { design: validSidepodOnlyDesign, count: 1 },
    ]);
    expect(compatibleGroupRackDesigns(lib, rackDesigns, undefined)).toEqual([
      { design: validSidepodOnlyDesign, count: 1 },
    ]);

    const checkV = parseVirtual(
      [
        'device_set_groups:',
        '  bad_typed:',
        '    role: patch',
        '    count: 1',
        '    device_type: new-patch-panel',
        '    rack_design: unmounted-spp-rack',
        '    ports: { front: mpo1 }',
        '  bad_untyped:',
        '    role: patch',
        '    count: 1',
        '    rack_design: unmounted-spp-rack',
        '    ports: { front: mpo1 }',
        '  ok_untyped:',
        '    role: patch',
        '    count: 1',
        '    rack_design: valid-spp-rack',
        '    ports: { front: mpo1 }',
      ].join('\n'),
    );
    expect(rackDesignProblems(lib, checkV, rackDesigns).map((p) => p.message)).toEqual([
      'group bad_typed: rack_design "Unmounted Sidepod Rack" (unmounted-spp-rack) has no rack-mounted placement of Acme 2RU Sidepod Panel (new-patch-panel)',
      'group bad_untyped: rack_design "Unmounted Sidepod Rack" (unmounted-spp-rack) has no rack-mounted IT device placements',
    ]);

    // Untyped `role: patch` group evaluates cleanly against mounted `sidepod-patch-panel` physical devices:
    const roleOnlyTopo = parseVirtual(
      [
        'device_set_groups:',
        '  spp:',
        '    role: patch',
        '    count: 1',
        '    ports: { front: mpo1 }',
      ].join('\n'),
    );
    const manualLayout = synthesizeDcLayoutFromTopo({
      topo: parseVirtual(
        [
          'device_set_groups:',
          '  spp:',
          '    role: patch',
          '    count: 1',
          '    device_type: new-patch-panel',
          '    ports: { front: mpo1 }',
        ].join('\n'),
      ),
      rackDesigns,
      lib,
    });
    const roleEval = evaluatePhysicalTopoMapping(
      lib,
      designs,
      manualLayout.layout,
      roleOnlyTopo,
      manualLayout.deviceLabels,
      manualLayout.mapping,
    );
    expect(roleEval.problems).toEqual([]);
    expect(roleEval.byGroup.get('spp')).toHaveLength(1);
  });
});
