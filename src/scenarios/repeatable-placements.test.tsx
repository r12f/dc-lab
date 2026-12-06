import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../domain/design/cross-rack';
import { expandPlacements, newPlacement, placementInstanceId } from '../domain/design/placement';
import { crossRackLayout, planCrossCables, pruneCrossCables } from '../domain/layout/cross-cables';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { rackPortLayout, sidePorts, traceDrawing, traceTopology } from '../domain/layout/topo-trace';
import type { CrossRackCable, CrossRackEnd } from '../domain/layout/types';
import { setPhysicalTopoSections } from '../domain/topo/edit';
import { topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { computeCablingLayout } from '../features/designer/cabling-view';
import { GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { compatibleGroupRackDesigns, TopoInspector } from '../features/topo/topo-inspector';
import { useAppStore } from '../state/store';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';

afterEach(() => {
  useAppStore.getState().setProject(project());
});

describe('Repeatable placements across Generate Layout, physical mapping, Cabling, and Topo tracing', () => {
  const baseLib = library();
  const qsfp400OpticId = baseLib.optics.items().find((o) => o.formFactor === 'QSFP112')?.id ?? 'qsfp112-400g-dr4';
  const frame = rackFrame({ id: 'net-42ru', units: 42 });

  const singlePortServer = device({
    id: 'acme-compute-server',
    name: 'Acme Compute Server',
    category: 'server',
    repeatable: true,
    height: { units: 1, system: 'RU' },
    depthMm: 800,
    weightKg: 20,
    power: { typicalW: 500, maxW: 1000 },
    ports: [portGroup({ id: 'p1', label: 'NIC', formFactor: 'QSFP112', count: 1, speedGbps: 400, lanes: 4 })],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: { p1: { mode: '1x400G', opticId: qsfp400OpticId } }, overrides: {} },
    ],
  });

  const leafSwitch800 = device({
    id: 'leaf-800',
    name: 'Leaf Switch',
    category: 'switch',
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
  });

  it('provisions 2 Compute Racks for 8 repeated servers, bills exact BOM watts, and maps full and partial racks', () => {
    const lib = library({ devices: [singlePortServer, leafSwitch800], racks: [frame] });

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [
        { ...newPlacement('pl-srv', singlePortServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
      ],
    });
    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      abbr: 'LF',
      placements: [newPlacement('pl-sw', leafSwitch800.id, 'SW1', { kind: 'rack', position: 41, face: 'front' })],
    });

    const yamlSrc = [
      'schema: dc-lab/topology@1',
      'name: Repeatable Server Test',
      'device_set_groups:',
      '  server:',
      `    device_type: ${singlePortServer.id}`,
      '    role: server',
      '    rack_design: compute-rack',
      '    count: 8',
      '    ports:',
      '      up: [p1/1]',
      '  leaf:',
      `    device_type: ${leafSwitch800.id}`,
      '    role: leaf',
      '    rack_design: leaf-rack',
      '    count: 2',
      '    ports:',
      '      down: [osfp/1, osfp/2, osfp/3, osfp/4, osfp/5, osfp/6, osfp/7, osfp/8]',
      'topo:',
      '  - name: server-leaf',
      '    from: { group: server, ports: up }',
      '    to: { group: leaf, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');

    const topo = parseVirtual(yamlSrc);
    const rackDesigns = [computeRack, leafRack];
    const lookup = (id: string) => rackDesigns.find((d) => d.id === id);

    expect(compatibleGroupRackDesigns(lib, rackDesigns, singlePortServer.id).map((x) => [x.design.id, x.count])).toEqual([
      ['compute-rack', 4],
    ]);
    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={rackDesigns}
        source={yamlSrc}
        virtual={topo}
        hardware={topoHardware(lib, topo)}
        selection={{ kind: 'group', name: 'server' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(inspHtml).toContain('Compute Rack (4 placements)');

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'repeatable-test', source: yamlSrc }}
        virtual={topo}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('8 → 2 racks');
    expect(dialogHtml).not.toContain('8 → 8 racks');

    const synth = synthesizeDcLayoutFromTopo({ topo, rackDesigns, lib, layoutName: 'Repeatable Hall' });
    expect(synth.warnings).toEqual([]);
    expect(synth.groupPlans.find((gp) => gp.group === 'server')).toMatchObject({
      deviceCount: 8,
      slotsPerRack: 4,
      rackCount: 2,
      totalSlots: 8,
      spareSlots: 0,
    });
    expect(synth.groupPlans.find((gp) => gp.group === 'leaf')).toMatchObject({
      deviceCount: 2,
      slotsPerRack: 1,
      rackCount: 2,
      totalSlots: 2,
      spareSlots: 0,
    });
    expect(synth.layout.assignments).toHaveLength(4);

    const dcBom = buildDcBom(lib, lookup, synth.layout);
    const serverBomLine = dcBom.find((l) => l.key === `device:${singlePortServer.id}`)!;
    expect(serverBomLine).toMatchObject({ qty: 8, unitW: 500 });
    expect(serverBomLine.qty * serverBomLine.unitW).toBe(4000);
    expect(computeDcMetrics(lib, lookup, synth.layout)).toMatchObject({ rackCount: 4, warnings: [] });

    const writtenYaml = setPhysicalTopoSections(yamlSrc, { deviceLabels: synth.deviceLabels, mapping: synth.mapping });
    expect(writtenYaml).toContain('device_labels:');
    expect(writtenYaml).toContain('mapping:');

    const evalRes = evaluatePhysicalTopoMapping(lib, lookup, synth.layout, topo, synth.deviceLabels, synth.mapping);
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.byGroup.get('server')!.map((m) => m.device.u)).toEqual([4, 3, 2, 1, 4, 3, 2, 1]);
    expect(evalRes.byGroup.get('leaf')).toHaveLength(2);

    const partialTopo = parseVirtual(yamlSrc.replace('count: 8', 'count: 6'));
    const partialSynth = synthesizeDcLayoutFromTopo({ topo: partialTopo, rackDesigns, lib });
    expect(partialSynth.groupPlans.find((gp) => gp.group === 'server')).toMatchObject({
      deviceCount: 6,
      slotsPerRack: 4,
      rackCount: 2,
      spareSlots: 2,
    });
    const partialEval = evaluatePhysicalTopoMapping(
      lib,
      lookup,
      partialSynth.layout,
      partialTopo,
      partialSynth.deviceLabels,
      partialSynth.mapping,
    );
    expect(partialEval.problems).toEqual([]);
    expect(partialEval.byGroup.get('server')!.map((m) => m.device.u)).toEqual([4, 3, 2, 1, 4, 3]);
  });

  it('wires and traces all repeated server instances end-to-end and prunes instance endpoints on device deletion', () => {
    const dualPortServer = device({
      id: 'acme-dual-server',
      name: 'Acme Dual Server',
      category: 'server',
      repeatable: true,
      height: { units: 2, system: 'RU' },
      ports: [portGroup({ id: 'p1', label: 'NIC', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4 })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: { p1: { mode: '1x400G', opticId: qsfp400OpticId } }, overrides: {} },
      ],
    });
    const leafSwitch400 = device({
      id: 'acme-leaf-400g',
      name: 'Acme 32x400G Leaf Switch',
      category: 'switch',
      ports: [portGroup({ id: 'swp', label: 'Downlinks', formFactor: 'QSFP112', count: 8, speedGbps: 400, lanes: 4, rows: 2 })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: { swp: { mode: '1x400G', opticId: qsfp400OpticId } }, overrides: {} },
      ],
    });
    const fullLib = library({ devices: [dualPortServer, leafSwitch400], racks: [frame] });

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [
        {
          ...newPlacement('pl-srv', dualPortServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          repeat: 4,
          breakoutProfileId: 'default',
        },
      ],
    });
    expect(computeCablingLayout(fullLib, computeRack, ['front']).devices.map((d) => d.p.label)).toEqual([
      'SRV4',
      'SRV3',
      'SRV2',
      'SRV1',
    ]);

    const expanded = expandPlacements(fullLib, computeRack);
    const markedCompute = toggleCrossRack(
      computeRack,
      expanded.flatMap((inst) => [
        { placementId: inst.id, portRef: 'p1/1' },
        { placementId: inst.id, portRef: 'p1/2' },
      ]),
      fullLib,
    );
    expect(markedCompute.error).toBeUndefined();
    computeRack.crossRack = markedCompute.crossRack;
    expect(crossRackLayout(fullLib, computeRack).map((d) => d.placement.label)).toEqual(['SRV4', 'SRV3', 'SRV2', 'SRV1']);

    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      abbr: 'LF',
      placements: [
        {
          ...newPlacement('pl-sw', leafSwitch400.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          breakoutProfileId: 'default',
        },
      ],
    });
    leafRack.crossRack = toggleCrossRack(
      leafRack,
      Array.from({ length: 8 }, (_, i) => ({ placementId: 'pl-sw', portRef: `swp/${i + 1}` })),
      fullLib,
    ).crossRack;

    const topo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: Dual Leaf Repeatable Trace',
        'device_set_groups:',
        '  server:',
        `    device_type: ${dualPortServer.id}`,
        '    role: server',
        '    rack_design: compute-rack',
        '    count: 8',
        '    ports:',
        '      up: [p1/1, p1/2]',
        '  leaf:',
        `    device_type: ${leafSwitch400.id}`,
        '    role: leaf',
        '    rack_design: leaf-rack',
        '    count: 2',
        '    ports:',
        '      down: [swp/1, swp/2, swp/3, swp/4, swp/5, swp/6, swp/7, swp/8]',
        'topo:',
        '  - name: server-leaf',
        '    from: { group: server, ports: up }',
        '    to: { group: leaf, ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const designs = [computeRack, leafRack];
    const lookup = (id: string) => designs.find((d) => d.id === id);
    const synth = synthesizeDcLayoutFromTopo({ topo, rackDesigns: designs, lib: fullLib });
    const cmpRacks = synth.layout.assignments.filter((a) => a.designId === computeRack.id);
    const lfRacks = synth.layout.assignments.filter((a) => a.designId === leafRack.id);
    expect(cmpRacks).toHaveLength(2);
    expect(lfRacks).toHaveLength(2);

    const fittingMedia = fullLib.cableMedia
      .items()
      .find(
        (m) =>
          m.ends.a.count === 1 &&
          m.ends.b.count === 1 &&
          !planCrossCables(
            fullLib,
            lookup,
            synth.layout,
            [{ assignmentId: cmpRacks[0]!.id, placementId: 'pl-srv', portRef: 'p1/1', connector: 1 }],
            [{ assignmentId: lfRacks[0]!.id, placementId: 'pl-sw', portRef: 'swp/1', connector: 1 }],
            m.id,
          ).error,
      )!;
    expect(fittingMedia).toBeDefined();

    const crossCables: CrossRackCable[] = [];
    let seq = 1;
    cmpRacks.forEach((cmp, rIdx) => {
      lfRacks.forEach((lf, lIdx) => {
        const aEnds: CrossRackEnd[] = Array.from({ length: 4 }, (_, k) => ({
          assignmentId: cmp.id,
          placementId: placementInstanceId('pl-srv', k),
          portRef: `p1/${lIdx + 1}`,
          connector: 1,
        }));
        const bEnds: CrossRackEnd[] = Array.from({ length: 4 }, (_, k) => ({
          assignmentId: lf.id,
          placementId: 'pl-sw',
          portRef: `swp/${rIdx * 4 + k + 1}`,
          connector: 1,
        }));
        const plan = planCrossCables(fullLib, lookup, { ...synth.layout, crossCables }, aEnds, bEnds, fittingMedia.id);
        expect(plan.error).toBeUndefined();
        for (const c of plan.cables) crossCables.push({ id: `xc-${seq++}`, ...c });
      });
    });
    expect(crossCables).toHaveLength(16);

    const cabledLayout = pruneCrossCables(lookup, { ...synth.layout, crossCables }, fullLib);
    expect(cabledLayout.crossCables).toHaveLength(16);
    expect(rackPortLayout(fullLib, computeRack).map((d) => d.placement.label)).toEqual(['SRV4', 'SRV3', 'SRV2', 'SRV1']);
    expect(sidePorts(fullLib, lookup, cabledLayout, { assignmentId: cmpRacks[0]!.id })).toHaveLength(8);

    const traceRes = traceTopology(
      fullLib,
      lookup,
      cabledLayout,
      { assignmentId: cmpRacks[0]!.id },
      { assignmentId: cmpRacks[1]!.id },
    );
    expect(traceRes.links).toHaveLength(16);

    const drawing = traceDrawing(
      fullLib,
      lookup,
      cabledLayout,
      {
        id: 'trace-1',
        name: 'CMP1 -> CMP2',
        layoutId: cabledLayout.id,
        a: { assignmentId: cmpRacks[0]!.id },
        b: { assignmentId: cmpRacks[1]!.id },
        ...traceRes,
      },
      new Set(),
    );
    expect(drawing.nodes).toHaveLength(10);
    expect(drawing.nodes.filter((n) => n.assignmentId === cmpRacks[0]!.id).map((n) => n.label).sort()).toEqual([
      'SRV1',
      'SRV2',
      'SRV3',
      'SRV4',
    ]);
    expect(drawing.nodes.filter((n) => n.assignmentId === cmpRacks[1]!.id).map((n) => n.label).sort()).toEqual([
      'SRV1',
      'SRV2',
      'SRV3',
      'SRV4',
    ]);

    useAppStore.getState().setProject(
      project({
        devices: [dualPortServer, leafSwitch400],
        racks: [frame],
        rackDesigns: [computeRack, leafRack],
        layouts: [cabledLayout],
      }),
    );
    useAppStore.getState().remove('devices', dualPortServer.id);
    const cleaned = useAppStore.getState().project;
    expect(cleaned.rackDesigns.find((d) => d.id === computeRack.id)?.crossRack ?? []).toEqual([]);
    expect(cleaned.layouts[0]?.crossCables ?? []).toEqual([]);
  });
});
