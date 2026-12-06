import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import { duplicateElements } from '../domain/layout/duplicate';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { infraGroups, infraWarnings, servedRacks } from '../domain/layout/infra';
import { computeDcMetrics } from '../domain/layout/metrics';
import { removeAssignments } from '../domain/layout/remove';
import type { DesignLookup } from '../domain/layout/tiles';
import type { DcLayout } from '../domain/layout/types';
import { parseVirtual, type Topology } from '../domain/topo/virtual';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../features/layout/layout-canvas';
import { TilePanel } from '../features/layout/tile-panel';
import type { LayoutEditor } from '../features/layout/use-layout-editor';
import { buildGeneratedLayoutCommit } from '../features/topo/generate-layout-dialog';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';

const noopEditor = {} as unknown as LayoutEditor;

function checkedLabelsInHtml(html: string): string[] {
  return [...html.matchAll(/<label[^>]*>\s*<input type="checkbox"([^>]*)\/>\s*([^<]+)<\/label>/g)]
    .filter((m) => /\bchecked=/.test(m[1]!))
    .map((m) => m[2]!.trim());
}

function makeSidecarCatalog() {
  const gpuTray = device({
    id: 'gpu-tray-lc',
    name: '1RU Liquid-Cooled GPU Compute Tray',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 6_200, maxW: 7_400 },
    psus: { count: 2, inlet: 'Busbar', ratedW: 0 },
    ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const busbarNode = device({
    id: 'busbar-lc-node-1ou',
    name: '1OU Busbar Liquid-Cooled Compute Tray',
    category: 'server',
    height: { units: 1, system: 'OU' },
    power: { typicalW: 3_500, maxW: 4_000 },
    psus: { count: 2, inlet: 'Busbar', ratedW: 0 },
    ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const sw = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1_600, maxW: 2_800 },
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
  });
  const powerShelf = device({
    id: 'ps-110kw',
    name: '3RU 110kW Power Shelf',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
  });
  const cduDev = device({
    id: 'cdu-110kw',
    name: 'In-Row CDU Sidecar 110kW',
    category: 'cdu',
    height: { units: 42 },
    power: { typicalW: 0, maxW: 0 },
    cooling: { capacityKw: 110, pumpW: 2_000 },
  });

  const netFrame = rackFrame({ id: 'net-48', units: 48, maxPowerW: 40_000 });
  const mgxFrame = rackFrame({ id: 'mgx-48', units: 48, maxPowerW: 140_000 });
  const orv3Frame = rackFrame({ id: 'orv3-44ou', units: 44, unitSystem: 'OU', maxPowerW: 33_000 });
  const powerFrame = rackFrame({ id: 'power-48', kind: 'power', units: 48 });
  const cduFrame = rackFrame({ id: 'cdu-sidecar-frame', kind: 'cdu', units: 48 });

  const lib = library({
    devices: [gpuTray, busbarNode, sw, powerShelf, cduDev],
    racks: [netFrame, mgxFrame, orv3Frame, powerFrame, cduFrame],
  });

  return { lib, gpuTray, busbarNode, sw, powerShelf, cduDev, netFrame, mgxFrame, orv3Frame, powerFrame, cduFrame };
}

describe('multi-sidecar CDU and Power row serves pooling across topo synthesis and layout UI', () => {
  it('binds every CDU sidecar in a row to all liquid-cooled IT racks and keeps remaining racks accounted for on edit, delete, or row duplicate', () => {
    const { lib, gpuTray, sw, cduDev, netFrame, cduFrame } = makeSidecarCatalog();

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: netFrame.id,
      abbr: 'GPU',
      placements: [1, 2, 3, 4].map((u) => newPlacement(`gpu-${u}`, gpuTray.id, `GPU${u}`, { kind: 'rack', position: u, face: 'front' })),
    });
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: netFrame.id,
      abbr: 'TOR',
      placements: [newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [computeRack, switchRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-pod',
      'dc:',
      '  id: hall-a',
      '  row_blocks: 1',
      '  rows_per_block: 1',
      '  tiles_per_row: 8',
      '  row_power_kw: 200',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      `    device_type: ${gpuTray.id}`,
      '    ports:',
      '      nic: be1',
      '  t0:',
      '    role: tor',
      '    count: 1',
      `    device_type: ${sw.id}`,
      '    ports:',
      '      down: osfp{1-16}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-800g',
    ].join('\n');

    const topo: Topology = { id: 'acme-pod', source };
    const virtual = parseVirtual(source);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Acme Pod',
    });

    const layout = commit.layout;
    const cdus = layout.assignments.filter((a) => a.designId === 'cdu-sidecar');
    const gpus = layout.assignments.filter((a) => a.designId === 'compute-rack');
    const tors = layout.assignments.filter((a) => a.designId === 'switch-rack');
    expect(cdus).toHaveLength(2);
    expect(gpus).toHaveLength(4);
    expect(tors).toHaveLength(1);

    const gpuIds = gpus.map((a) => a.id);
    const gpuLabels = gpus.map((a) => a.label);
    const [firstCdu, secondCdu] = cdus;

    expect(firstCdu!.serves).toEqual(gpuIds);
    expect(secondCdu!.serves).toEqual(gpuIds);
    expect(firstCdu!.serves).not.toBe(secondCdu!.serves);
    expect(servedRacks(lib, designs, layout, secondCdu!).map((a) => a.label)).toEqual(gpuLabels);

    const secondInspectorHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [secondCdu!.id] }}
        onSelect={() => {}}
      />,
    );
    expect(checkedLabelsInHtml(secondInspectorHtml)).toEqual(gpuLabels.map((lbl) => `${lbl} · R01`));
    expect(secondInspectorHtml).toContain('Group (2 racks) cooling 220.0 kW vs IT max 118.4 kW');

    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [secondCdu!.id] }}
        onSelect={() => {}}
      />,
    );
    expect([...canvasHtml.matchAll(/stroke-dasharray="120 80"/g)]).toHaveLength(4);

    expect(computeDcMetrics(lib, designs, layout).warnings).toEqual([]);
    const initialSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(initialSummaryHtml).toContain(`CDU ${firstCdu!.label} + ${secondCdu!.label}`);
    expect(initialSummaryHtml).toContain(gpuLabels.join(', '));
    expect(initialSummaryHtml).toContain('220.0 / 118.4 kW');

    const afterDeleteFirstCdu = removeAssignments(layout, [firstCdu!.id]);
    expect(computeDcMetrics(lib, designs, afterDeleteFirstCdu).warnings).toContain(
      `${secondCdu!.label}: cooling 110.00 kW < 118.40 kW max of ${gpuLabels.join(', ')}`,
    );
    const summaryAfterFirstDeleted = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={afterDeleteFirstCdu} />,
    );
    expect(summaryAfterFirstDeleted).toContain(`CDU ${secondCdu!.label}`);
    expect(summaryAfterFirstDeleted).toContain(gpuLabels.join(', '));
    expect(summaryAfterFirstDeleted).toContain('110.0 / 118.4 kW');
    expect(summaryAfterFirstDeleted).toMatch(/<tr class="warn"><td>CDU /);

    const afterDeleteSecondCdu = removeAssignments(layout, [secondCdu!.id]);
    expect(computeDcMetrics(lib, designs, afterDeleteSecondCdu).warnings).toContain(
      `${firstCdu!.label}: cooling 110.00 kW < 118.40 kW max of ${gpuLabels.join(', ')}`,
    );

    const afterDeleteFirstGpu = removeAssignments(layout, [gpus[0]!.id]);
    const remainingGpuIds = gpuIds.slice(1);
    expect(afterDeleteFirstGpu.assignments.find((a) => a.id === firstCdu!.id)?.serves).toEqual(remainingGpuIds);
    expect(afterDeleteFirstGpu.assignments.find((a) => a.id === secondCdu!.id)?.serves).toEqual(remainingGpuIds);
    expect(infraGroups(lib, designs, afterDeleteFirstGpu, 'cdu')).toMatchObject([
      { infraIds: [firstCdu!.id, secondCdu!.id], itIds: remainingGpuIds, capacityKw: 220, loadKw: 88.8, ok: true },
    ]);

    const afterUncheckFirstOnCdu1: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.id === firstCdu!.id ? { ...a, serves: gpuIds.slice(1) } : a)),
    };
    expect(infraGroups(lib, designs, afterUncheckFirstOnCdu1, 'cdu')).toMatchObject([
      { infraIds: [firstCdu!.id, secondCdu!.id], itIds: [...gpuIds.slice(1), gpuIds[0]!], capacityKw: 220, loadKw: 118.4, ok: true },
    ]);

    const partitioned: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) => {
        if (a.id === firstCdu!.id) return { ...a, serves: gpuIds.slice(0, 2) };
        if (a.id === secondCdu!.id) return { ...a, serves: gpuIds.slice(2) };
        return a;
      }),
    };
    expect(infraWarnings(lib, designs, partitioned)).toEqual([]);
    expect(infraGroups(lib, designs, partitioned, 'cdu')).toMatchObject([
      { infraIds: [firstCdu!.id], itIds: gpuIds.slice(0, 2), capacityKw: 110, loadKw: 59.2, ok: true },
      { infraIds: [secondCdu!.id], itIds: gpuIds.slice(2), capacityKw: 110, loadKw: 59.2, ok: true },
    ]);

    const duplicated = duplicateElements(layout, 'row', [layout.colos[0]!.rows[0]!.id]);
    const copiedRowId = duplicated.ids[0];
    const copiedCdus = duplicated.layout.assignments.filter((a) => a.rowId === copiedRowId && a.designId === 'cdu-sidecar');
    const copiedGpuIds = duplicated.layout.assignments
      .filter((a) => a.rowId === copiedRowId && a.designId === 'compute-rack')
      .map((a) => a.id);
    expect(copiedCdus).toHaveLength(2);
    expect(copiedCdus[0]!.serves).toEqual(copiedGpuIds);
    expect(copiedCdus[1]!.serves).toEqual(copiedGpuIds);
  });

  it('binds 2nd+ Power Rack and 3rd+ CDU sidecars in a row to all row target IT racks and flags deficits when 1st sidecar is deleted', () => {
    const { lib, busbarNode, sw, powerShelf, cduDev, netFrame, orv3Frame, powerFrame, cduFrame } = makeSidecarCatalog();

    const busbarCompute: RackDesign = rackDesign({
      id: 'busbar-compute',
      name: 'Busbar Compute Rack',
      templateId: orv3Frame.id,
      abbr: 'CMP',
      placements: [1, 2, 3, 4, 5, 6, 7, 8].map((ou) =>
        newPlacement(`n-${ou}`, busbarNode.id, `N${ou}`, { kind: 'rack', position: ou, face: 'front' }),
      ),
    });
    const acTorRack: RackDesign = rackDesign({
      id: 'ac-tor',
      name: 'AC Switch Rack',
      templateId: netFrame.id,
      abbr: 'TOR',
      placements: [newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const powerSidecar: RackDesign = rackDesign({
      id: 'power-sidecar',
      name: 'Power Sidecar',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf.id, 'PS1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const cduSidecar: RackDesign = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [busbarCompute, acTorRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const topo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: acme-busbar-row',
        'dc:',
        '  id: hall-b',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 16',
        '  row_power_kw: 400',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 64',
        `    device_type: ${busbarNode.id}`,
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 1',
        `    device_type: ${sw.id}`,
        '    ports:',
        '      down: osfp{1-64}',
        'topo:',
        '  - name: server-t0',
        '    from: { group: server, ports: nic }',
        '    to:   { group: t0,     ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
        '    cable: dac-800g',
      ].join('\n'),
    );

    const res = synthesizeDcLayoutFromTopo({ topo, rackDesigns, lib });
    const pwrRacks = res.layout.assignments.filter((a) => a.designId === 'power-sidecar');
    const cduRacks = res.layout.assignments.filter((a) => a.designId === 'cdu-sidecar');
    const cmpRacks = res.layout.assignments.filter((a) => a.designId === 'busbar-compute');
    expect(pwrRacks).toHaveLength(3);
    expect(cduRacks).toHaveLength(3);
    expect(cmpRacks).toHaveLength(8);

    const cmpIds = cmpRacks.map((a) => a.id);
    const cmpLabels = cmpRacks.map((a) => a.label);
    for (const pwr of pwrRacks) expect(pwr.serves).toEqual(cmpIds);
    expect(pwrRacks[0]!.serves).not.toBe(pwrRacks[1]!.serves);
    expect(pwrRacks[1]!.serves).not.toBe(pwrRacks[2]!.serves);
    for (const cdu of cduRacks) expect(cdu.serves).toEqual(cmpIds);
    expect(cduRacks[0]!.serves).not.toBe(cduRacks[1]!.serves);
    expect(cduRacks[1]!.serves).not.toBe(cduRacks[2]!.serves);

    const secondPwrInspectorHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={res.layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [pwrRacks[1]!.id] }}
        onSelect={() => {}}
      />,
    );
    expect(checkedLabelsInHtml(secondPwrInspectorHtml)).toEqual(cmpLabels.map((lbl) => `${lbl} · R01`));
    expect(secondPwrInspectorHtml).toContain('Group (3 racks) supply 329.4 kW vs IT max 256.0 kW');
    expect(computeDcMetrics(lib, designs, res.layout).warnings).toEqual([]);

    const afterDeleteFirstPair = removeAssignments(res.layout, [pwrRacks[0]!.id, cduRacks[0]!.id]);
    const warnings = computeDcMetrics(lib, designs, afterDeleteFirstPair).warnings;
    expect(warnings).toContain(
      `${pwrRacks[1]!.label} + ${pwrRacks[2]!.label}: supply 219.60 kW < 256.00 kW max of ${cmpLabels.join(', ')}`,
    );
    expect(warnings).toContain(
      `${cduRacks[1]!.label} + ${cduRacks[2]!.label}: cooling 220.00 kW < 256.00 kW max of ${cmpLabels.join(', ')}`,
    );
  });

  it('renders row-wide CDU pooling in DcSummaryPanel and end-placed ToR racks in LayoutCanvas for multi-pod stamps with row_position: ends', () => {
    const { lib, gpuTray, sw, cduDev, netFrame, mgxFrame, cduFrame } = makeSidecarCatalog();

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: mgxFrame.id,
      abbr: 'GPU',
      placements: [1, 2, 3, 4].map((u) => newPlacement(`gpu-${u}`, gpuTray.id, `GPU${u}`, { kind: 'rack', position: u, face: 'front' })),
    });
    const torRack = rackDesign({
      id: 'tor-switch-rack',
      name: 'ToR Switch Rack',
      templateId: netFrame.id,
      abbr: 'TOR',
      placements: [newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const spineRack = rackDesign({
      id: 'spine-switch-rack',
      name: 'Spine Switch Rack',
      templateId: netFrame.id,
      abbr: 'SPN',
      placements: [1, 3].map((u, idx) => newPlacement(`spn-${idx + 1}`, sw.id, `SPN${idx + 1}`, { kind: 'rack', position: u, face: 'front' })),
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [computeRack, torRack, spineRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-wide-row',
      'dc:',
      '  tiles_per_row: 20',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      `    device_type: ${gpuTray.id}`,
      '    rack_design: compute-rack',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 8',
      `    device_type: ${sw.id}`,
      '    rack_design: tor-switch-rack',
      '    row_position: ends',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-4}',
      '      up: osfp{5-6}',
      '  spine:',
      '    role: spine',
      '    count: 2',
      `    device_type: ${sw.id}`,
      '    rack_design: spine-switch-rack',
      '    ports:',
      '      down: osfp{1-8}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t0-spine',
      '    from: { group: t0,    ports: up }',
      '    to:   { group: spine, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo: Topology = { id: 'acme-wide-row', source };
    const virtual = parseVirtual(source);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Acme Wide Row',
    });

    expect(parseVirtual(commit.nextSource).problems).toEqual([]);
    expect(computeDcMetrics(lib, designs, commit.layout).warnings).toEqual([]);

    const summaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={commit.layout} />);
    expect(summaryHtml).toContain('CDU C01-R02-08 + C01-R02-13');
    expect(summaryHtml).toContain('C01-R02-09, C01-R02-10, C01-R02-11, C01-R02-12');
    expect(summaryHtml).toContain('220.0 / 118.4 kW');
    expect(summaryHtml).not.toContain('440.0 / 118.4 kW');

    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={commit.layout}
        editor={noopEditor}
        selection={undefined}
        onSelect={() => {}}
      />,
    );
    expect(canvasHtml).toContain('14/20 tiles');
    for (const endLabel of ['C01-R02-01', 'C01-R02-02', 'C01-R02-03', 'C01-R02-04', 'C01-R02-17', 'C01-R02-18', 'C01-R02-19', 'C01-R02-20']) {
      expect(canvasHtml).toContain(endLabel);
    }
  });
});
