import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { rackSummary } from '../../features/layout/rack-summary';
import { GenerateLayoutDialog } from '../../features/topo/generate-layout-dialog';
import { compatibleGroupRackDesigns, TopoInspector } from '../../features/topo/topo-inspector';
import { buildRackBom } from '../bom/rack-bom';
import { reconcileDesignPorts, toggleCrossRack } from '../design/cross-rack';
import { newDesign } from '../design/factory';
import { computeRackMetrics } from '../design/metrics';
import { expandPlacements, nextLabel, newPlacement, placementInstanceId } from '../design/placement';
import type { DeviceDefinition } from '../device/types';
import { crossRackLayout, planCrossCables, pruneCrossCables } from '../layout/cross-cables';
import { evaluatePhysicalTopoMapping, synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { rackPortLayout, sidePorts, traceDrawing, traceTopology } from '../layout/topo-trace';
import type { CrossRackCable, CrossRackEnd } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { setPhysicalTopoSections } from '../topo/edit';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { useAppStore } from '../../state/store';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

describe('repeatable device placements across Rack Designer metrics, Generate Layout, physical mapping, and Cabling/Tracing', () => {
  const baseCatalogLib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
  const rackTemplateId = 'network-42ru-600';
  const qsfp400OpticId =
    baseCatalogLib.optics.items().find((o) => o.formFactor === 'QSFP112')?.id ??
    'qsfp112-400g-dr4';

  const acmeServer: DeviceDefinition = {
    id: 'acme-compute-server',
    name: 'Acme Compute Server',
    category: 'server',
    repeatable: true,
    height: { units: 1, system: 'RU' },
    depthMm: 800,
    weightKg: 20,
    power: { typicalW: 500, maxW: 1000 },
    ports: [
      {
        id: 'p1',
        label: 'NIC',
        role: 'data',
        face: 'front',
        formFactor: 'QSFP112',
        count: 1,
        speedGbps: 400,
        lanes: 4,
        rows: 1,
        breakoutModes: [],
      },
    ],
    breakoutProfiles: [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          p1: { mode: '1x400G', opticId: qsfp400OpticId },
        },
        overrides: {},
      },
    ],
  };

  const leafSwitchId = 'switch-64x800g-osfp';

  const makeLib = (extraDevices: DeviceDefinition[] = []) =>
    new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [acmeServer, ...extraDevices],
    });

  it('counts all N repeated hardware instances in Rack Designer Devices and rackSummary while excluding Empty (Reserved)', () => {
    const lib = makeLib();
    const computeRack = newDesign('compute-rack', 'Compute Rack', rackTemplateId, 'CMP');
    const srv = newPlacement('pl-srv', acmeServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    srv.repeat = 4;
    computeRack.placements.push(srv);

    const m1 = computeRackMetrics(lib, computeRack);
    expect(m1).toMatchObject({
      usedUnits: 4,
      totalUnits: 42,
      deviceCount: 4,
      typicalW: 2000,
      maxW: 4000,
      deviceWeightKg: 80,
      warnings: [],
    });

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={computeRack} />);
    expect(summaryHtml).toContain('Devices');
    expect(summaryHtml).toContain('>4<');
    expect(summaryHtml).toContain('2.00 kW');

    const bom1 = buildRackBom(lib, computeRack);
    expect(bom1.find((l) => l.key === `device:${acmeServer.id}`)).toMatchObject({
      qty: 4,
      unitW: 500,
      notes: ['SRV1 x4'],
    });

    // Adding Empty (Reserved) ×6 occupies units (4 + 6 = 10) without incrementing hardware `deviceCount` or BOM.
    const rsv = newPlacement('pl-rsv', 'reserved', 'RSV1', { kind: 'rack', position: 10, face: 'front' });
    rsv.repeat = 6;
    const withReserved = { ...computeRack, placements: [...computeRack.placements, rsv] };

    const m2 = computeRackMetrics(lib, withReserved);
    expect(m2).toMatchObject({
      usedUnits: 10,
      deviceCount: 4,
      typicalW: 2000,
      maxW: 4000,
      deviceWeightKg: 80,
    });

    const tooltipLines = rackSummary(
      lib,
      (id) => (id === withReserved.id ? withReserved : undefined),
      { id: 'a1', rowId: 'r1', startTile: 0, designId: withReserved.id, label: 'R01-01' },
    );
    expect(tooltipLines).toContain('Units 10/42 · 4 device(s)');
    expect(tooltipLines).toContain('  4× Acme Compute Server');
    expect(tooltipLines.some((l) => l.includes('Reserved'))).toBe(false);
  });

  it('provisions 2 Compute Racks (8 servers, 4.00 kW in DC BOM) instead of 8 racks and maps all 8 server instances cleanly', () => {
    const lib = makeLib();

    const computeRack = newDesign('compute-rack', 'Compute Rack', rackTemplateId, 'CMP');
    const srv = newPlacement('pl-srv', acmeServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    srv.repeat = 4;
    computeRack.placements.push(srv);

    const leafRack = newDesign('leaf-rack', 'Leaf Rack', rackTemplateId, 'LF');
    const sw = newPlacement('pl-sw', leafSwitchId, 'SW1', { kind: 'rack', position: 41, face: 'front' });
    leafRack.placements.push(sw);

    const yamlSrc = [
      'topology: Repeatable Server Test',
      'version: 1',
      'device_set_groups:',
      '  server:',
      `    device_type: ${acmeServer.id}`,
      '    role: server',
      '    rack_design: compute-rack',
      '    count: 8',
      '    ports:',
      '      up: [p1/1]',
      '  leaf:',
      `    device_type: ${leafSwitchId}`,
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

    // TopoInspector & compatibleGroupRackDesigns report 4 server placements per Compute Rack.
    expect(compatibleGroupRackDesigns(lib, rackDesigns, acmeServer.id).map((x) => [x.design.id, x.count])).toEqual([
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

    // Render GenerateLayoutDialog preview and verify `8 → 2 racks` (not `8 → 8 racks`) and `Total racks: 4`.
    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'repeatable-test', name: 'Repeatable Server Test', source: yamlSrc }}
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

    const synth = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib,
      layoutName: 'Repeatable Hall',
    });
    expect(synth.warnings).toEqual([]);

    const serverPlan = synth.groupPlans.find((gp) => gp.group === 'server')!;
    const leafPlan = synth.groupPlans.find((gp) => gp.group === 'leaf')!;
    expect(serverPlan).toMatchObject({
      deviceCount: 8,
      slotsPerRack: 4,
      rackCount: 2,
      totalSlots: 8,
      spareSlots: 0,
    });
    expect(leafPlan).toMatchObject({
      deviceCount: 2,
      slotsPerRack: 1,
      rackCount: 2,
      totalSlots: 2,
      spareSlots: 0,
    });
    expect(synth.layout.assignments).toHaveLength(4);
    expect(synth.layout.assignments.filter((a) => a.designId === computeRack.id)).toHaveLength(2);
    expect(synth.layout.assignments.filter((a) => a.designId === leafRack.id)).toHaveLength(2);

    // DC BOM bills exact 8 servers (4.00 kW), not 32 servers (16.00 kW).
    const dcBom = buildDcBom(lib, lookup, synth.layout);
    const serverBomLine = dcBom.find((l) => l.key === `device:${acmeServer.id}`)!;
    expect(serverBomLine).toMatchObject({
      qty: 8,
      unitW: 500,
    });
    expect(serverBomLine.qty * serverBomLine.unitW).toBe(4000);

    const dcM = computeDcMetrics(lib, lookup, synth.layout);
    expect(dcM.rackCount).toBe(4);
    expect(dcM.warnings).toEqual([]);

    // Write back `device_labels:` and `mapping:` and verify physical mapping maps all 8 server instances (U4..U1 × 2 racks).
    const writtenYaml = setPhysicalTopoSections(yamlSrc, {
      deviceLabels: synth.deviceLabels,
      mapping: synth.mapping,
    });
    expect(writtenYaml).toContain('device_labels:');
    expect(writtenYaml).toContain('mapping:');

    const evalRes = evaluatePhysicalTopoMapping(
      lib,
      lookup,
      synth.layout,
      topo,
      synth.deviceLabels,
      synth.mapping,
    );
    expect(evalRes.problems).toEqual([]);
    const mappedServers = evalRes.byGroup.get('server')!;
    const mappedLeaves = evalRes.byGroup.get('leaf')!;
    expect(mappedServers).toHaveLength(8);
    expect(mappedLeaves).toHaveLength(2);
    expect(mappedServers.map((m) => m.device.u)).toEqual([4, 3, 2, 1, 4, 3, 2, 1]);

    // Partial rack case (`count: 6` servers across 2 Compute Racks -> 2 spare slots in second rack, `u: "{3-4}"`).
    const partialTopo = parseVirtual(yamlSrc.replace('count: 8', 'count: 6'));
    const partialSynth = synthesizeDcLayoutFromTopo({
      topo: partialTopo,
      rackDesigns,
      lib,
    });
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

  it('exposes SRV1..SRVN across Cabling, Cross-rack cabling, and Topo tracing so all 8 repeated servers wire and trace end-to-end', () => {
    const dualPortServer: DeviceDefinition = {
      ...acmeServer,
      id: 'acme-dual-server',
      height: { units: 2, system: 'RU' },
      ports: [
        {
          ...acmeServer.ports[0],
          count: 2,
        },
      ],
    };
    const lib = makeLib([dualPortServer]);

    const computeRack = newDesign('compute-rack', 'Compute Rack', rackTemplateId, 'CMP');
    const srv = newPlacement('pl-srv', dualPortServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    srv.repeat = 4;
    srv.breakoutProfileId = 'default';
    computeRack.placements.push(srv);

    // `expandPlacements` stacks 4 × 2RU servers at U1, U3, U5, U7 with labels SRV1..SRV4, and `nextLabel` yields SRV5.
    const expanded = expandPlacements(lib, computeRack);
    expect(expanded.map((p) => ({ id: p.id, label: p.label, pos: p.mount.kind === 'rack' ? p.mount.position : -1 }))).toEqual([
      { id: 'pl-srv', label: 'SRV1', pos: 1 },
      { id: 'pl-srv@2', label: 'SRV2', pos: 3 },
      { id: 'pl-srv@3', label: 'SRV3', pos: 5 },
      { id: 'pl-srv@4', label: 'SRV4', pos: 7 },
    ]);
    expect(nextLabel(computeRack, 'SRV')).toBe('SRV5');

    // Rack Designer Cabling view lays out all 4 stacked server instances top-to-bottom (`SRV4`, `SRV3`, `SRV2`, `SRV1`).
    const cabLayout = computeCablingLayout(lib, computeRack, ['front']);
    expect(cabLayout.devices.map((d) => d.p.label)).toEqual(['SRV4', 'SRV3', 'SRV2', 'SRV1']);

    // Mark both ports (`p1/1`, `p1/2`) on all 4 server instances as cross-rack (8 cross-rack connectors per Compute Rack).
    const allServerCrossSelection = expanded.flatMap((inst) => [
      { placementId: inst.id, portRef: 'p1/1' },
      { placementId: inst.id, portRef: 'p1/2' },
    ]);
    const markedCompute = toggleCrossRack(computeRack, allServerCrossSelection, lib);
    expect(markedCompute.error).toBeUndefined();
    computeRack.crossRack = markedCompute.crossRack;
    expect(crossRackLayout(lib, computeRack).map((d) => d.placement.label)).toEqual(['SRV4', 'SRV3', 'SRV2', 'SRV1']);

    // Shrinking `repeat` from 4 -> 2 prunes copies 3..4 cleanly via `reconcileDesignPorts`.
    const shrunk = reconcileDesignPorts(lib, {
      ...computeRack,
      placements: [{ ...srv, repeat: 2 }],
    });
    expect(shrunk.crossRack?.map((e) => e.placementId)).toEqual(['pl-srv', 'pl-srv', 'pl-srv@2', 'pl-srv@2']);

    // Configure Leaf Rack with 8 × 400G QSFP112 ports marked cross-rack.
    const leafSwitch400: DeviceDefinition = {
      id: 'acme-leaf-400g',
      name: 'Acme 32x400G Leaf Switch',
      category: 'switch',
      height: { units: 1, system: 'RU' },
      depthMm: 600,
      weightKg: 12,
      power: { typicalW: 800, maxW: 1200 },
      ports: [
        {
          id: 'swp',
          label: 'Downlinks',
          role: 'data',
          face: 'front',
          formFactor: 'QSFP112',
          count: 8,
          speedGbps: 400,
          lanes: 4,
          rows: 2,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: {
            swp: { mode: '1x400G', opticId: qsfp400OpticId },
          },
          overrides: {},
        },
      ],
    };
    const fullLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [acmeServer, dualPortServer, leafSwitch400],
    });

    const leafRack = newDesign('leaf-rack', 'Leaf Rack', rackTemplateId, 'LF');
    const sw = newPlacement('pl-sw', leafSwitch400.id, 'SW1', { kind: 'rack', position: 42, face: 'front' });
    sw.breakoutProfileId = 'default';
    leafRack.placements.push(sw);
    leafRack.crossRack = toggleCrossRack(
      leafRack,
      Array.from({ length: 8 }, (_, i) => ({ placementId: 'pl-sw', portRef: `swp/${i + 1}` })),
      fullLib,
    ).crossRack;

    const topo = parseVirtual(
      [
        'topology: Dual Leaf Repeatable Trace',
        'version: 1',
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
    const synth = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: designs,
      lib: fullLib,
    });
    const cmpRacks = synth.layout.assignments.filter((a) => a.designId === computeRack.id);
    const lfRacks = synth.layout.assignments.filter((a) => a.designId === leafRack.id);
    expect(cmpRacks).toHaveLength(2);
    expect(lfRacks).toHaveLength(2);

    // Wire every server copy (SRV1..SRV4) in both Compute Racks to Leaf Rack 1 (`p1/1`) and Leaf Rack 2 (`p1/2`) via 1-to-1 media.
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
            [{ assignmentId: cmpRacks[0].id, placementId: 'pl-srv', portRef: 'p1/1', connector: 1 }],
            [{ assignmentId: lfRacks[0].id, placementId: 'pl-sw', portRef: 'swp/1', connector: 1 }],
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
        expect(plan.cables).toHaveLength(4);
        for (const c of plan.cables) crossCables.push({ id: `xc-${seq++}`, ...c });
      });
    });
    expect(crossCables).toHaveLength(16);

    const cabledLayout = pruneCrossCables(lookup, { ...synth.layout, crossCables }, fullLib);
    expect(cabledLayout.crossCables).toHaveLength(16);

    // `rackPortLayout` and `sidePorts` expose all 4 server instances (8 ports per Compute Rack).
    expect(rackPortLayout(fullLib, computeRack).map((d) => d.placement.label)).toEqual(['SRV4', 'SRV3', 'SRV2', 'SRV1']);
    expect(sidePorts(fullLib, lookup, cabledLayout, { assignmentId: cmpRacks[0].id })).toHaveLength(8);

    // `traceTopology` between Compute Rack 1 and Compute Rack 2 walks all 16 cross-rack links across all 8 servers + 2 switches.
    const traceRes = traceTopology(
      fullLib,
      lookup,
      cabledLayout,
      { assignmentId: cmpRacks[0].id },
      { assignmentId: cmpRacks[1].id },
    );
    expect(traceRes.links).toHaveLength(16);

    const fullTrace = {
      id: 'trace-1',
      name: 'CMP1 -> CMP2',
      layoutId: cabledLayout.id,
      a: { assignmentId: cmpRacks[0].id },
      b: { assignmentId: cmpRacks[1].id },
      ...traceRes,
    };
    const drawing = traceDrawing(fullLib, lookup, cabledLayout, fullTrace, new Set());
    expect(drawing.nodes).toHaveLength(10); // 4 servers in CMP1 + 2 switches + 4 servers in CMP2
    expect(
      drawing.nodes
        .filter((n) => n.assignmentId === cmpRacks[0].id)
        .map((n) => n.label)
        .sort(),
    ).toEqual(['SRV1', 'SRV2', 'SRV3', 'SRV4']);
    expect(
      drawing.nodes
        .filter((n) => n.assignmentId === cmpRacks[1].id)
        .map((n) => n.label)
        .sort(),
    ).toEqual(['SRV1', 'SRV2', 'SRV3', 'SRV4']);

    // Deleting a repeatable device from the project prunes all `@2..@n` instance endpoints too.
    useAppStore.getState().setProject({
      ...emptyProject(),
      devices: [acmeServer, dualPortServer, leafSwitch400],
      rackDesigns: [computeRack, leafRack],
      layouts: [cabledLayout],
    });
    useAppStore.getState().remove('devices', dualPortServer.id);
    const cleaned = useAppStore.getState().project;
    expect(cleaned.rackDesigns.find((d) => d.id === computeRack.id)?.crossRack ?? []).toEqual([]);
    expect(cleaned.layouts[0]?.crossCables ?? []).toEqual([]);
  });
});
