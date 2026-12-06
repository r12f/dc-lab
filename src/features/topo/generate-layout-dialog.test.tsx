import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { newDesign } from '../../domain/design/factory';
import { newPlacement } from '../../domain/design/placement';
import { parseVirtual, type Topology, topologyName } from '../../domain/topo/virtual';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { buildGeneratedLayoutCommit, GenerateLayoutDialog, type GeneratedLayoutCommit } from './generate-layout-dialog';
import { floorWarnings } from '../../domain/layout/floor-plan';
import * as fromTopo from '../../domain/layout/from-topo';
import { buildDcBom, computeDcMetrics } from '../../domain/layout/metrics';
import type { DesignLookup } from '../../domain/layout/tiles';
import { estimateTopoBom } from '../../domain/topo/bom';
import { expandTopoConnections } from '../../domain/topo/connections';
import { topoDoc } from '../../domain/topo/edit';
import { click, findButtonByText, render, setCheckbox, setInputValue } from '../../test/ui';
import { formatDcSpecSummary } from './topo-inspector';

describe('GenerateLayoutDialog zero-rack guard', () => {
  it('disables Generate when total racks is 0, warns on infrastructure-template designs, and preserves existing YAML', () => {
    const leafSwitch = device({
      id: 'leaf-switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [leafSwitch] });

    const source = [
      'schema: dc-lab/topology@1',
      'name: Leaf Pod',
      'dc:',
      '  id: pod1',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 4',
      `    device_type: ${leafSwitch.id}`,
      '    ports:',
      '      up: osfp{1-4}',
      'device_labels:',
      '  - name: rack',
      '    values:',
      '      - value: R01-01',
      '        match: { group: leaf }',
      'mapping:',
      '  - group: leaf',
      '    members:',
      '      - select: { rack: R01-01 }',
    ].join('\n');
    const topo: Topology = { id: 'leaf-pod', source };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

    const accidentalCduSwitchRack = {
      ...newDesign('leaf-on-cdu', 'Leaf Switch Rack', 'cdu-rack-sidecar', 'LEAF'),
      placements: [newPlacement('sw1', leafSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={topo}
        virtual={virtual}
        lib={lib}
        rackDesigns={[accidentalCduSwitchRack]}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('Unmapped (no matching rack design)');
    expect(dialogHtml).toContain('uses an infrastructure (cdu) rack template');
    expect(dialogHtml).toContain('Cannot generate an empty layout');
    expect(dialogHtml).toMatch(/<button[^>]*disabled=""[^>]*>Generate<\/button>/);

    const commitZero = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: [accidentalCduSwitchRack],
      existingLayouts: [],
      layoutName: 'Leaf Pod',
      writeBackDeviceLabels: true,
    });
    expect(commitZero.layout.assignments).toHaveLength(0);
    expect(commitZero.nextSource).toBe(source);
    expect(commitZero.nextSource).toContain('value: R01-01');
    expect(commitZero.nextSource).not.toContain('device_labels: []');
    expect(commitZero.nextSource).not.toContain('mapping: []');
  });
});

function makeServer2u() {
  return device({
    id: 'srv-2u',
    name: '2U Server',
    category: 'server',
    height: { units: 2 },
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfp28', label: 'DATA', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
  });
}

function makeSw800() {
  return device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        rows: 4,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
  });
}

function makeSw400() {
  return device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
}

function makeGpuTray800() {
  return device({
    id: 'gpu-1u-800g',
    name: '1RU GPU Compute Tray',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 6200, maxW: 7400 },
    psus: undefined,
    ports: [
      portGroup({ id: 'be', label: 'BACKEND', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G', '4x200G'] }),
    ],
  });
}

describe('GenerateLayoutDialog and buildGeneratedLayoutCommit', () => {
  it('defaults Layout name and dc fields, synthesizes once on mount, supports replace/no-writeback, and gates overwrite confirmation', () => {
    const srvDev = makeServer2u();
    const swDev = makeSw800();
    const srvRack = rackDesign({
      id: 'srv-rack-16',
      name: 'Server Compute Rack',
      templateId: 'server-48ru-800',
      abbr: 'SRV',
      placements: Array.from({ length: 16 }, (_, i) =>
        newPlacement(`s${i + 1}`, srvDev.id, `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });
    const torRack = rackDesign({
      id: 'tor-rack-8',
      name: 'ToR Leaf Rack',
      templateId: 'network-48ru-600',
      abbr: 'TOR',
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`sw${i + 1}`, swDev.id, `SW${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
      ),
    });
    const lib = library({ devices: [srvDev, swDev], rackDesigns: [srvRack, torRack] });

    const validTopo: Topology = {
      id: 'pod-topo',
      source: [
        'schema: dc-lab/topology@1',
        'name: Pod Alpha',
        '# Preserve top comment',
        'dc:',
        '  id: dc-west',
        '  row_blocks: 2',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 32',
        `    device_type: ${srvDev.id}`,
        '    rack_design: srv-rack-16',
        '    partitions:',
        '      - { key: su, count: 2 }',
        '    ports:',
        '      nic: qsfp28_{1-4}',
        '  t0:',
        '    role: tor',
        '    count: 8',
        `    device_type: ${swDev.id}`,
        '    rack_design: tor-rack-8',
        '    partitions:',
        '      - { key: su, count: 2 }',
        '    ports:',
        '      down: osfp{1-16}',
        'topo:',
        '  - name: server-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
        '    cable: dac-100g',
        '',
      ].join('\n'),
    };
    const virtual = parseVirtual(validTopo.source);

    const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');
    let dialogHtml: string;
    try {
      dialogHtml = renderToStaticMarkup(
        <GenerateLayoutDialog
          topo={validTopo}
          virtual={virtual}
          lib={lib}
          rackDesigns={[srvRack, torRack]}
          existingLayouts={[]}
          onCancel={() => {}}
          onConfirm={() => {}}
        />,
      );
      expect(synthSpy).toHaveBeenCalledTimes(1);
    } finally {
      synthSpy.mockRestore();
    }
    expect(dialogHtml).toContain('value="Pod Alpha"');
    expect(dialogHtml).toContain('value="2"');
    expect(dialogHtml).toContain('Server Compute Rack');
    expect(dialogHtml).toContain('ToR Leaf Rack');
    expect(dialogHtml).toContain('Avg cable length');
    expect(dialogHtml).toMatch(/aria-label="Write back device_labels"[^>]*checked=""/);
    expect(dialogHtml).toMatch(/<button[^>]*>Generate<\/button>/);

    const commit1 = buildGeneratedLayoutCommit({
      topo: validTopo,
      virtual,
      lib,
      rackDesigns: [srvRack, torRack],
      existingLayouts: [],
      layoutName: topologyName(validTopo.source) || validTopo.id,
      dcSpec: virtual.dc,
    });
    expect(commit1.replacedExisting).toBe(false);
    expect(commit1.layout.name).toBe('Pod Alpha');
    expect(commit1.nextSource).toContain('# Preserve top comment');
    expect(commit1.nextSource).toContain('id: dc-west');
    expect(commit1.nextSource).toContain('device_labels:');
    expect(commit1.nextSource).toContain('mapping:');
    expect(parseVirtual(commit1.nextSource).problems).toEqual([]);
    expect(topoDoc(commit1.nextSource).dc).toMatchObject({ id: 'dc-west', row_blocks: 2 });

    const commitReplace = buildGeneratedLayoutCommit({
      topo: validTopo,
      virtual,
      lib,
      rackDesigns: [srvRack, torRack],
      existingLayouts: [commit1.layout],
      layoutName: '  Pod Alpha  ',
      dcSpec: { ...virtual.dc, rowsPerBlock: 4 },
    });
    expect(commitReplace.replacedExisting).toBe(true);
    expect(commitReplace.layout.id).toBe(commit1.layout.id);

    const commitNoWriteBack = buildGeneratedLayoutCommit({
      topo: validTopo,
      virtual,
      lib,
      rackDesigns: [srvRack, torRack],
      existingLayouts: [],
      layoutName: 'Pod Alpha Separate',
      dcSpec: virtual.dc,
      writeBackDeviceLabels: false,
    });
    expect(commitNoWriteBack.nextSource).toBe(validTopo.source);

    const overwriteDialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={validTopo}
        virtual={virtual}
        lib={lib}
        rackDesigns={[srvRack, torRack]}
        existingLayouts={[commit1.layout]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(overwriteDialogHtml).toContain('aria-label="Confirm overwrite existing layout"');
    expect(overwriteDialogHtml).toMatch(/<button[^>]*disabled=""[^>]*>Replace Layout<\/button>/);
  });

  it('previews spare-slot warnings and shared multi-tier ToR racks accurately', () => {
    const gpuDev = makeGpuTray800();
    const cduDev = device({
      id: 'cdu-110',
      name: 'CDU Sidecar 110kW',
      category: 'cdu',
      height: { units: 48 },
      power: { typicalW: 0, maxW: 0 },
      cooling: { capacityKw: 110, pumpW: 0 },
    });
    const sw100 = device({
      id: 'sw-64x100g',
      name: '64x100G QSFP28 Switch',
      category: 'switch',
      height: { units: 2 },
      power: { typicalW: 350, maxW: 650 },
      ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 64, speedGbps: 100, lanes: 4 })],
    });
    const sw800 = makeSw800();

    const compute18 = rackDesign({
      id: 'cmp-18',
      name: 'Compute 18-Node Rack',
      templateId: 'mgx-48ru',
      abbr: 'CMP',
      placements: Array.from({ length: 18 }, (_, i) =>
        newPlacement(`g${i + 1}`, gpuDev.id, `GPU${i + 1}`, { kind: 'rack', position: 1 + i, face: 'front' }),
      ),
    });
    const cduSidecar = rackDesign({
      id: 'cdu-110-rack',
      name: 'CDU Sidecar 110kW',
      templateId: 'cdu-rack-sidecar',
      abbr: 'CDU',
      placements: [newPlacement('cdu1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const sharedTorRack = rackDesign({
      id: 'shared-tor',
      name: 'Shared Multi-Tier ToR Rack',
      templateId: 'network-48ru-600',
      abbr: 'MTR',
      placements: [
        ...Array.from({ length: 4 }, (_, i) =>
          newPlacement(`m${i + 1}`, sw100.id, `M${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
        ),
        ...Array.from({ length: 2 }, (_, i) =>
          newPlacement(`d${i + 1}`, sw800.id, `D${i + 1}`, { kind: 'rack', position: 20 + i * 3, face: 'front' }),
        ),
      ],
    });

    const rackDesigns = [compute18, sharedTorRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [gpuDev, cduDev, sw100, sw800] });

    const topo: Topology = {
      id: 'mixed-topo',
      source: [
        'schema: dc-lab/topology@1',
        'name: mixed-pod',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 100',
        `    device_type: ${gpuDev.id}`,
        '    rack_design: cmp-18',
        '    ports:',
        '      be: be1',
        '  mgmt_tor:',
        '    role: tor',
        '    count: 8',
        `    device_type: ${sw100.id}`,
        '    rack_design: shared-tor',
        '    ports:',
        '      down: qsfp28_{1-50}',
        '  data_tor:',
        '    role: leaf',
        '    count: 4',
        `    device_type: ${sw800.id}`,
        '    rack_design: shared-tor',
        '    ports:',
        '      down: osfp{1-50}',
        'topo:',
        '  - name: srv-data',
        '    from: { group: server, ports: be }',
        '    to:   { group: data_tor, ports: down }',
        '    pattern: { type: round-robin, per_pair: 1 }',
        '',
      ].join('\n'),
    };
    const virtual = parseVirtual(topo.source);
    expect(virtual.problems).toEqual([]);

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={topo}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('100 → 6 racks');
    expect(dialogHtml).toContain('8 spare');
    expect(dialogHtml).toContain('unused spare devices');
    expect(dialogHtml).toMatch(/Shared\s*\(mgmt_tor \+ data_tor\)/);

    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: topologyName(topo.source) || topo.id,
    });
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, commit.layout).warnings).toEqual([]);
    expect(parseVirtual(commit.nextSource).problems).toEqual([]);
  });

  it('blocks insufficient DC grid/row/tile capacity, auto-sizes cleared fields, and previews all grid colos including empty rooms', async () => {
    const srvDev = makeServer2u();
    const swDev = makeSw400();
    const serverRack = rackDesign({
      id: 'srv-rack-600',
      name: 'Server Rack',
      templateId: 'network-48ru-600',
      abbr: 'SRV',
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`srv-${i + 1}`, srvDev.id, `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });
    const switchRack = rackDesign({
      id: 'sw-rack-600',
      name: 'Switch Rack',
      templateId: 'network-48ru-600',
      abbr: 'SW',
      placements: [newPlacement('sw-1', swDev.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [serverRack, switchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [srvDev, swDev] });

    const podSource = [
      'schema: dc-lab/topology@1',
      'name: pod-capacity',
      'dc:',
      '  id: hall-a',
      '  row_blocks: 1',
      '  rows_per_block: 2',
      '  tiles_per_row: 2',
      '  row_power_kw: 200',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 24',
      `    device_type: ${srvDev.id}`,
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: eth1',
      '  t0:',
      '    role: tor',
      '    count: 2',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      down: p{1-12}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-400g-qsfpdd',
    ].join('\n');
    const podTopo: Topology = { id: 'pod-capacity', source: podSource };
    const podVirtual = parseVirtual(podSource);
    expect(podVirtual.problems).toEqual([]);

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');
    try {
      const { container } = await render(
        <GenerateLayoutDialog
          topo={podTopo}
          virtual={podVirtual}
          lib={lib}
          rackDesigns={rackDesigns}
          existingLayouts={[]}
          onCancel={() => {}}
          onConfirm={(c) => {
            confirmedCommit = c;
          }}
        />,
      );

      expect(synthSpy).toHaveBeenCalledTimes(1);

      const findInputByAria = (aria: string) =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

      const coloRowsInput = findInputByAria('Dialog colo rows');
      const coloColumnsInput = findInputByAria('Dialog colo columns');
      const coloPowerKwInput = findInputByAria('Dialog colo power (kW)');
      const rowBlocksInput = findInputByAria('Dialog row blocks');
      const rowsPerBlockInput = findInputByAria('Dialog rows per block');
      const tilesPerRowInput = findInputByAria('Dialog tiles per row');
      const rowPowerKwInput = findInputByAria('Dialog row power (kW)');

      expect(coloRowsInput.getAttribute('placeholder')).toBe('1');
      expect(coloColumnsInput.getAttribute('placeholder')).toBe('1');
      expect(coloPowerKwInput.getAttribute('placeholder')).toBe('no limit');
      expect(coloRowsInput.value).toBe('');
      expect(coloColumnsInput.value).toBe('');
      expect(coloPowerKwInput.value).toBe('');

      for (const inp of [rowBlocksInput, rowsPerBlockInput, tilesPerRowInput, rowPowerKwInput]) {
        expect(inp.getAttribute('placeholder')).toBe('auto');
      }
      expect(rowBlocksInput.value).toBe('1');
      expect(rowsPerBlockInput.value).toBe('2');
      expect(tilesPerRowInput.value).toBe('2');
      expect(rowPowerKwInput.value).toBe('200');
      expect(container.textContent).toContain('needs 2 colos, the DC has 1 (1 × 1)');

      expect(findButtonByText(container, 'Generate')!.disabled).toBe(true);
      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeUndefined();

      setInputValue(coloRowsInput, '1');
      expect(container.textContent).not.toContain('dc.colo_rows and dc.colo_columns go together');
      expect(container.textContent).toContain('needs 2 colos, the DC has 1 (1 × 1)');
      expect(findButtonByText(container, 'Generate')!.disabled).toBe(true);

      setInputValue(coloColumnsInput, '2');
      expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);
      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
      expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);
      const twoColoParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(twoColoParsed.problems).toEqual([]);
      expect(twoColoParsed.dc).toEqual({
        id: 'hall-a',
        coloRows: 1,
        coloColumns: 2,
        rowBlocks: 1,
        rowsPerBlock: 2,
        tilesPerRow: 2,
        rowPowerKw: 200,
      });
      expect(formatDcSpecSummary(twoColoParsed.dc)).toBe('1 × 2 = 2 colos × 2 rows × 2 tiles · 400 kW per colo · 800 kW DC');

      confirmedCommit = undefined;
      setInputValue(coloRowsInput, '');
      setInputValue(coloColumnsInput, '');
      setInputValue(rowBlocksInput, '');
      setInputValue(tilesPerRowInput, '');

      expect(rowBlocksInput.value).toBe('');
      expect(tilesPerRowInput.value).toBe('');
      expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);
      expect(container.textContent).toContain('2 rows · 8 tiles/row');

      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos[0]!.rows).toHaveLength(2);
      expect(confirmedCommit!.layout.colos[0]!.rows.every((r) => r.tileCount === 8)).toBe(true);
      const autoSizedParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(autoSizedParsed.problems).toEqual([]);
      expect(autoSizedParsed.dc).toEqual({ id: 'hall-a', rowsPerBlock: 2, rowPowerKw: 200 });

      confirmedCommit = undefined;
      setInputValue(rowsPerBlockInput, '');
      setInputValue(rowPowerKwInput, '');
      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.synthesis.effectiveDcSpec.rowPowerKw).toBe(400);
      expect(confirmedCommit!.synthesis.effectiveDcSpec.tilesPerRow).toBe(8);
      const allClearedParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(allClearedParsed.problems).toEqual([]);
      expect(allClearedParsed.dc).toEqual({ id: 'hall-a' });

      confirmedCommit = undefined;
      setInputValue(coloRowsInput, '1');
      setInputValue(coloColumnsInput, '3');
      setInputValue(coloPowerKwInput, '25');
      setInputValue(rowBlocksInput, '1');
      setInputValue(rowsPerBlockInput, '2');
      setInputValue(tilesPerRowInput, '4');
      setInputValue(rowPowerKwInput, '200');

      const previewTable = container.queryAll(
        (el) => el.tagName === 'TABLE' && el.getAttribute('aria-label') === 'Per-colo layout preview',
      )[0]!;
      expect(previewTable).toBeDefined();
      expect(previewTable.textContent).toContain('C01');
      expect(previewTable.textContent).toContain('C02');
      expect(previewTable.textContent).toContain('C03');
      expect(previewTable.textContent).toContain('0 / 25 kW');
      expect(previewTable.textContent).toContain('Total (3 colos)');

      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
      expect(confirmedCommit!.layout.colos[2]!.rows).toHaveLength(2);
      expect(confirmedCommit!.synthesis.coloSummaries[2]!.rackCount).toBe(0);
      const multiColoParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(multiColoParsed.problems).toEqual([]);
      expect(Object.keys(topoDoc(confirmedCommit!.nextSource).dc as Record<string, unknown>)).toEqual([
        'id',
        'colo_rows',
        'colo_columns',
        'colo_power_kw',
        'row_blocks',
        'rows_per_block',
        'tiles_per_row',
        'row_power_kw',
      ]);
      expect(multiColoParsed.dc).toEqual({
        id: 'hall-a',
        coloRows: 1,
        coloColumns: 3,
        coloPowerKw: 25,
        rowBlocks: 1,
        rowsPerBlock: 2,
        tilesPerRow: 4,
        rowPowerKw: 200,
      });
    } finally {
      synthSpy.mockRestore();
    }

    const wideServerRack = rackDesign({
      id: 'wide-srv-800',
      name: 'Wide 800mm Server Rack',
      templateId: 'server-48ru-800',
      abbr: 'WSRV',
      placements: [newPlacement('wsrv-1', srvDev.id, 'WSRV1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const narrowHallSource = [
      'schema: dc-lab/topology@1',
      'name: narrow-hall',
      'dc:',
      '  id: narrow-a',
      '  row_blocks: 1',
      '  rows_per_block: 2',
      '  tiles_per_row: 1',
      '  row_power_kw: 200',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 2',
      `    device_type: ${srvDev.id}`,
      '    ports:',
      '      nic: eth1',
      'topo: []',
    ].join('\n');
    const wideCommit = buildGeneratedLayoutCommit({
      topo: { id: 'narrow-hall', source: narrowHallSource },
      virtual: parseVirtual(narrowHallSource),
      lib,
      rackDesigns: [wideServerRack],
      existingLayouts: [],
      layoutName: 'narrow-hall',
    });
    expect(wideCommit.synthesis.problems.some((p) => p.includes('exceeding tiles_per_row (1)'))).toBe(true);
    expect(wideCommit.layout.colos).toEqual([]);
    expect(wideCommit.layout.assignments).toEqual([]);
    expect(wideCommit.nextSource).toBe(narrowHallSource);
  });

  it('honors group row_position (center vs ends) in GenerateLayoutDialog and buildGeneratedLayoutCommit', () => {
    const srvDev = makeServer2u();
    const swDev = makeSw800();
    const srvRack = rackDesign({
      id: 'srv-600',
      name: 'Server Rack',
      templateId: 'network-48ru-600',
      abbr: 'SRV',
      placements: Array.from({ length: 16 }, (_, i) =>
        newPlacement(`s${i + 1}`, srvDev.id, `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });
    const torRack = rackDesign({
      id: 'tor-600',
      name: 'ToR Rack',
      templateId: 'network-48ru-600',
      abbr: 'TOR',
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`t${i + 1}`, swDev.id, `TOR${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
      ),
    });
    const rackDesigns = [srvRack, torRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [srvDev, swDev] });

    const makeSource = (rowPosLine: string) =>
      [
        'schema: dc-lab/topology@1',
        'name: stamp-row-pos',
        'dc:',
        '  id: hall-rp',
        '  row_blocks: 2',
        '  rows_per_block: 2',
        '  tiles_per_row: 6',
        '  row_power_kw: 400',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 256',
        `    device_type: ${srvDev.id}`,
        '    rack_design: srv-600',
        '    partitions:',
        '      - { key: su, count: 4 }',
        '    ports:',
        '      nic: p{1-8}',
        '  t0:',
        '    role: tor',
        '    count: 32',
        `    device_type: ${swDev.id}`,
        '    rack_design: tor-600',
        ...(rowPosLine ? [`    ${rowPosLine}`] : []),
        '    partitions:',
        '      - { key: su, count: 4 }',
        '    ports:',
        '      down: osfp{1-64}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n');

    const srcCenter = makeSource('');
    const virtCenter = parseVirtual(srcCenter);
    const commitCenter = buildGeneratedLayoutCommit({
      topo: { source: srcCenter },
      virtual: virtCenter,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Stamp Center',
    });
    expect(parseVirtual(commitCenter.nextSource).problems).toEqual([]);
    expect(computeDcMetrics(lib, designs, commitCenter.layout).warnings).toEqual([]);
    for (const row of commitCenter.layout.colos[0]!.rows) {
      const seq = commitCenter.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.designId);
      expect(seq).toEqual(['srv-600', 'srv-600', 'tor-600', 'tor-600', 'srv-600', 'srv-600']);
    }

    const srcEnds = makeSource('row_position: ends');
    const virtEnds = parseVirtual(srcEnds);
    const dialogEndsHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 't-ends', source: srcEnds }}
        virtual={virtEnds}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogEndsHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">24</div>');

    const commitEnds = buildGeneratedLayoutCommit({
      topo: { source: srcEnds },
      virtual: virtEnds,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Stamp Ends',
    });
    expect(commitEnds.nextSource).toContain('row_position: ends');
    expect(parseVirtual(commitEnds.nextSource).problems).toEqual([]);
    expect(computeDcMetrics(lib, designs, commitEnds.layout).warnings).toEqual([]);
    for (const row of commitEnds.layout.colos[0]!.rows) {
      const seq = commitEnds.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.designId);
      expect(seq).toEqual(['tor-600', 'srv-600', 'srv-600', 'srv-600', 'srv-600', 'tor-600']);
    }
    expect(commitEnds.synthesis.averageCableLengthM).toBeGreaterThan(commitCenter.synthesis.averageCableLengthM);
  });

  it('previews exact Cross-rack cables, Avg cable length, and partial-row centering for intra-group rings and multi-slice round-robin', () => {
    const sw32 = device({
      id: 'sw-32x800g',
      name: '32x800G OSFP Switch',
      category: 'switch',
      height: { units: 1 },
      power: { typicalW: 750, maxW: 1500 },
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 32,
          speedGbps: 800,
          lanes: 8,
          rows: 2,
          breakoutModes: ['2x400G', '4x200G', '8x100G'],
        }),
      ],
    });
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-48ru-600',
      abbr: 'SWR',
      placements: [newPlacement('sw-1', sw32.id, 'SW-1', { kind: 'rack', position: 24, face: 'front' })],
    });
    const dualSwitchRack = rackDesign({
      id: 'dual-switch-rack',
      name: 'Dual Switch Rack',
      templateId: 'network-48ru-600',
      abbr: 'DSW',
      placements: [
        newPlacement('sw-1', sw32.id, 'SW-1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw-2', sw32.id, 'SW-2', { kind: 'rack', position: 24, face: 'front' }),
      ],
    });
    const rackDesigns = [switchRack, dualSwitchRack];
    const lib = library({ devices: [sw32] });

    const ringYaml = [
      'schema: dc-lab/topology@1',
      'name: torus-ring',
      'dc:',
      '  tiles_per_row: 6',
      'device_set_groups:',
      '  ring:',
      '    role: switch',
      '    count: 8',
      `    device_type: ${sw32.id}`,
      '    rack_design: switch-rack',
      '    ports:',
      '      peer:',
      '        ports: osfp{1-4}',
      '        optic: osfp-800g-2xdr4-ihs',
      'topo:',
      '  - name: ring-links',
      '    from: { group: ring, ports: peer }',
      '    to:   { group: ring, ports: peer }',
      '    pattern: { type: round-robin, per_pair: 2 }',
      '    cable: mpo12-smf',
    ].join('\n');

    const ringVirt = parseVirtual(ringYaml);
    expect(ringVirt.problems).toEqual([]);
    const ringBom = estimateTopoBom(lib, ringVirt, {});
    expect(ringBom.links).toBe(16);
    expect(ringBom.cableBom[0]?.qty).toBe(32);

    const ringDialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'topo-ring', source: ringYaml }}
        virtual={ringVirt}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(ringDialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">8</div>');
    expect(ringDialogHtml).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">32</div>');
    expect(ringDialogHtml).not.toContain('<div class="stat-label">Avg cable length</div><div class="stat-value">0.0 m</div>');

    const ringCommit = buildGeneratedLayoutCommit({
      topo: { source: ringYaml },
      virtual: ringVirt,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'torus-ring',
    });
    expect(
      ringCommit.layout.assignments
        .filter((a) => a.rowId === 'row-2')
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.label),
    ).toEqual(['C01-R02-03', 'C01-R02-04']);

    const planeRrYaml = [
      'schema: dc-lab/topology@1',
      'name: plane-rr',
      'device_set_groups:',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      `    device_type: ${sw32.id}`,
      '    rack_design: dual-switch-rack',
      '    partitions:',
      '      - { key: plane, count: 2 }',
      '    ports:',
      '      up: osfp{1-2}',
      '  t2:',
      '    role: spine',
      '    count: 4',
      `    device_type: ${sw32.id}`,
      '    rack_design: dual-switch-rack',
      '    ports:',
      '      down: osfp{1-2}',
      'topo:',
      '  - name: t1-t2',
      '    from: { group: t1, key: "${plane}", ports: up }',
      '    to:   { group: t2, ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '    cable: dac-800g',
    ].join('\n');

    const planeRrVirt = parseVirtual(planeRrYaml);
    expect(planeRrVirt.problems).toEqual([]);
    const conns = expandTopoConnections(lib, planeRrVirt);
    expect(conns.map((c) => `${c.fromDeviceId}<->${c.toDeviceId}`)).toEqual([
      't1-1<->t2-1',
      't1-2<->t2-2',
      't1-3<->t2-3',
      't1-4<->t2-4',
    ]);

    const planeRrDialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'topo-plane-rr', source: planeRrYaml }}
        virtual={planeRrVirt}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">4</div>');
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">0</div>');
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Avg cable length</div><div class="stat-value">0.0 m</div>');
  });

  it('keeps omitted YAML dc fields blank (auto) so multi-colo splits auto-size per-colo rows and write back only present or user-set keys', async () => {
    const swDev = makeSw800();
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-42ru-600',
      abbr: 'ASR',
      placements: [newPlacement('sw-1', swDev.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [switchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [swDev] });

    const fabricSource = [
      'schema: dc-lab/topology@1',
      'name: fabric-16su',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 320',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 16 }',
      '    ports:',
      '      up: "osfp{1-4}"',
      '  t1:',
      '    role: spine',
      '    count: 64',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 16 }',
      '    ports:',
      '      down: "osfp{1-20}"',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${su}", ports: up }',
      '    to: { group: t1, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');
    const fabricTopo: Topology = { id: 'fabric-16su', source: fabricSource };
    const fabricVirtual = parseVirtual(fabricSource);
    expect(fabricVirtual.problems).toEqual([]);
    expect(fabricVirtual.dc).toBeUndefined();

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');
    try {
      const { container, rerender } = await render(
        <GenerateLayoutDialog
          topo={fabricTopo}
          virtual={fabricVirtual}
          lib={lib}
          rackDesigns={rackDesigns}
          existingLayouts={[]}
          onCancel={() => {}}
          onConfirm={(c) => {
            confirmedCommit = c;
          }}
        />,
      );

      expect(synthSpy).toHaveBeenCalledTimes(1);

      const findInputByAria = (aria: string) =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

      for (const aria of [
        'Dialog colo rows',
        'Dialog colo columns',
        'Dialog colo power (kW)',
        'Dialog row blocks',
        'Dialog rows per block',
        'Dialog tiles per row',
        'Dialog row power (kW)',
      ]) {
        expect(findInputByAria(aria).value).toBe('');
      }
      expect(container.textContent).toContain('45.6 × 18.4 m (16 rows · 24 tiles/row)');

      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos).toHaveLength(1);
      expect(confirmedCommit!.layout.colos[0]!.rows).toHaveLength(16);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toBeUndefined();
      expect(parseVirtual(confirmedCommit!.nextSource).problems).toEqual([]);

      confirmedCommit = undefined;
      setInputValue(findInputByAria('Dialog colo power (kW)'), '500');
      expect(container.textContent).toContain('needs 2 colos, the DC has 1 (1 × 1)');
      expect(findButtonByText(container, 'Generate')!.disabled).toBe(true);

      setInputValue(findInputByAria('Dialog colo rows'), '1');
      setInputValue(findInputByAria('Dialog colo columns'), '2');
      expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);
      expect(container.textContent).toContain('2 colos × 38.4 × 18.4 m (13 rows · 24 tiles/row)');
      expect(container.textContent).not.toContain('2 colos × 45.6 × 18.4 m (16 rows · 24 tiles/row)');

      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      expect(confirmedCommit!.layout.colos.map((c) => c.rows.length)).toEqual([13, 13]);
      expect(
        confirmedCommit!.synthesis.coloSummaries.map((s) => ({
          name: s.name,
          tilesUsed: s.tilesUsed,
          totalTiles: s.totalTiles,
          emptyRows: s.emptyRows,
        })),
      ).toEqual([
        { name: 'C01', tilesUsed: 312, totalTiles: 312, emptyRows: 0 },
        { name: 'C02', tilesUsed: 72, totalTiles: 312, emptyRows: 10 },
      ]);
      expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
      expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);
      expect(parseVirtual(confirmedCommit!.nextSource).problems).toEqual([]);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
        colo_rows: 1,
        colo_columns: 2,
        colo_power_kw: 500,
      });

      const partialSource = `dc:\n  id: dc-east\n  tiles_per_row: 24\n${fabricSource}`;
      const partialTopo: Topology = { ...fabricTopo, id: 'partial-dc', source: partialSource };
      const partialVirtual = parseVirtual(partialSource);
      expect(partialVirtual.problems).toEqual([]);

      confirmedCommit = undefined;
      rerender(
        <GenerateLayoutDialog
          key="partial-dc"
          topo={partialTopo}
          virtual={partialVirtual}
          lib={lib}
          rackDesigns={rackDesigns}
          existingLayouts={[]}
          onCancel={() => {}}
          onConfirm={(c) => {
            confirmedCommit = c;
          }}
        />,
      );

      expect(findInputByAria('Dialog colo rows').value).toBe('');
      expect(findInputByAria('Dialog colo columns').value).toBe('');
      expect(findInputByAria('Dialog colo power (kW)').value).toBe('');
      expect(findInputByAria('Dialog row blocks').value).toBe('');
      expect(findInputByAria('Dialog rows per block').value).toBe('');
      expect(findInputByAria('Dialog tiles per row').value).toBe('24');
      expect(findInputByAria('Dialog row power (kW)').value).toBe('');

      setInputValue(findInputByAria('Dialog colo rows'), '2');
      setInputValue(findInputByAria('Dialog colo columns'), '2');
      expect(container.textContent).toContain('4 colos × 16.8 × 18.4 m (4 rows · 24 tiles/row)');

      click(findButtonByText(container, 'Generate')!);
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.synthesis.coloSummaries.every((s) => s.emptyRows === 0)).toBe(true);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
        id: 'dc-east',
        colo_rows: 2,
        colo_columns: 2,
        tiles_per_row: 24,
      });
    } finally {
      synthSpy.mockRestore();
    }
  });

  it('renders dedicated ToR and Spine rack plans without Shared badge when t1 role does not substring-match Spine', () => {
    const gpuDev = makeGpuTray800();
    const swDev = makeSw800();
    const srvRack = rackDesign({
      id: 'server-rack',
      name: 'Server Rack',
      templateId: 'mgx-48ru',
      abbr: 'SRV',
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu${i + 1}`, gpuDev.id, `GPU${i + 1}`, { kind: 'rack', position: i + 1, face: 'front' }),
      ),
    });
    const torRack = rackDesign({
      id: 'tor-rack',
      name: 'ToR Rack',
      templateId: 'network-42ru-600',
      abbr: 'TOR',
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`tor${i + 1}`, swDev.id, `TOR${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });
    const spineRack = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: 'network-42ru-600',
      abbr: 'SPN',
      placements: Array.from({ length: 2 }, (_, i) =>
        newPlacement(`spn${i + 1}`, swDev.id, `SPN${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });

    const source = [
      'schema: dc-lab/topology@1',
      'name: clos-pod',
      'dc:',
      '  colo_rows: 1',
      '  colo_columns: 2',
      '  colo_power_kw: 120',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 32',
      `    device_type: ${gpuDev.id}`,
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 16',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: { ports: "osfp{9-12}", optic: osfp-800g-dr8-ihs }',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      `    device_type: ${swDev.id}`,
      '    ports:',
      '      down: { ports: "osfp{1-16}", optic: osfp-800g-dr8-ihs }',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-800g',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo16-smf',
    ].join('\n');

    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);
    const lib = library({ devices: [gpuDev, swDev] });

    const html = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'clos-pod', source }}
        virtual={virtual}
        lib={lib}
        rackDesigns={[srvRack, torRack, spineRack]}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    expect(html).not.toContain('Shared (');
    expect(html).toContain('Server Rack');
    expect(html).toContain('ToR Rack');
    expect(html).toContain('Spine Rack');
    expect(html).toContain('32 → 4 racks');
    expect(html).toContain('16 → 4 racks');
    expect(html).toContain('4 → 2 racks');
    expect(html).toContain('118.4 / 120 kW');
    expect(html).toContain('112 / 120 kW');
  });

  it('removes pre-filled dc floorplan fields from YAML when cleared to blank (auto) and preserves auto-sizing on reopen', async () => {
    const swDev = makeSw800();
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-42ru-600',
      abbr: 'SW',
      placements: [newPlacement('sw-1', swDev.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [switchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [swDev] });

    const prefilledSource = [
      'schema: dc-lab/topology@1',
      'name: fabric-clear',
      '',
      'dc:',
      '  colo_rows: 2',
      '  colo_columns: 2',
      '  row_blocks: 4',
      '  tiles_per_row: 16',
      '  row_power_kw: 300',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 32',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      up: osfp{1-4}',
      '  t1:',
      '    role: spine',
      '    count: 8',
      `    device_type: ${swDev.id}`,
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-16}',
      '',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${su}", ports: up }',
      '    to:   { group: t1, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');
    const prefilledTopo: Topology = { id: 'fabric-clear', source: prefilledSource };
    const prefilledVirtual = parseVirtual(prefilledSource);
    expect(prefilledVirtual.problems).toEqual([]);

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const { container, rerender } = await render(
      <GenerateLayoutDialog
        key="initial"
        topo={prefilledTopo}
        virtual={prefilledVirtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={(c) => {
          confirmedCommit = c;
        }}
      />,
    );

    const findInputByAria = (aria: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

    expect(findInputByAria('Dialog colo rows').value).toBe('2');
    expect(findInputByAria('Dialog colo columns').value).toBe('2');
    expect(findInputByAria('Dialog colo power (kW)').value).toBe('');
    expect(findInputByAria('Dialog row blocks').value).toBe('4');
    expect(findInputByAria('Dialog rows per block').value).toBe('');
    expect(findInputByAria('Dialog tiles per row').value).toBe('16');
    expect(findInputByAria('Dialog row power (kW)').value).toBe('300');

    setInputValue(findInputByAria('Dialog colo rows'), '1');
    setInputValue(findInputByAria('Dialog colo columns'), '2');
    setInputValue(findInputByAria('Dialog row blocks'), '');
    setInputValue(findInputByAria('Dialog tiles per row'), '');
    setInputValue(findInputByAria('Dialog row power (kW)'), '');
    setInputValue(findInputByAria('Dialog colo power (kW)'), '35');

    expect(container.textContent).toContain('2 colos × 9.6 × 16.0 m (1 rows · 20 tiles/row)');

    click(findButtonByText(container, 'Generate')!);
    expect(confirmedCommit).toBeDefined();
    expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
    expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);

    const afterGenerateParsed = parseVirtual(confirmedCommit!.nextSource);
    expect(afterGenerateParsed.problems).toEqual([]);
    expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
      colo_rows: 1,
      colo_columns: 2,
      colo_power_kw: 35,
    });
    expect(formatDcSpecSummary(afterGenerateParsed.dc)).toBe('1 × 2 = 2 colos · 35 kW per colo · 70 kW DC');

    const updatedTopo: Topology = { ...prefilledTopo, source: confirmedCommit!.nextSource };
    const firstLayout = confirmedCommit!.layout;
    confirmedCommit = undefined;

    rerender(
      <GenerateLayoutDialog
        key="reopened"
        topo={updatedTopo}
        virtual={afterGenerateParsed}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[firstLayout]}
        onCancel={() => {}}
        onConfirm={(c) => {
          confirmedCommit = c;
        }}
      />,
    );

    expect(findInputByAria('Dialog colo rows').value).toBe('1');
    expect(findInputByAria('Dialog colo columns').value).toBe('2');
    expect(findInputByAria('Dialog colo power (kW)').value).toBe('35');
    expect(findInputByAria('Dialog row blocks').value).toBe('');
    expect(findInputByAria('Dialog rows per block').value).toBe('');
    expect(findInputByAria('Dialog tiles per row').value).toBe('');
    expect(findInputByAria('Dialog row power (kW)').value).toBe('');

    setInputValue(findInputByAria('Dialog colo rows'), '');
    setInputValue(findInputByAria('Dialog colo columns'), '');
    setInputValue(findInputByAria('Dialog colo power (kW)'), '100');
    expect(container.textContent).not.toContain('2 colos ×');
    expect(container.textContent).toContain('2 rows · 20 tiles/row');

    setInputValue(findInputByAria('Dialog colo power (kW)'), '');
    setCheckbox(findInputByAria('Confirm overwrite existing layout'), true);
    click(findButtonByText(container, 'Replace Layout')!);
    expect(confirmedCommit).toBeDefined();
    expect(confirmedCommit!.replacedExisting).toBe(true);
    expect(parseVirtual(confirmedCommit!.nextSource).problems).toEqual([]);
    expect(topoDoc(confirmedCommit!.nextSource).dc).toBeUndefined();

    const underSizedRowBlocksSource = prefilledSource.replace(
      'dc:\n  colo_rows: 2\n  colo_columns: 2\n  row_blocks: 4\n  tiles_per_row: 16\n  row_power_kw: 300',
      'dc:\n  row_blocks: 1\n  rows_per_block: 1\n  tiles_per_row: 20\n  row_power_kw: 300',
    );
    const underSizedRowBlocksVirt = parseVirtual(underSizedRowBlocksSource);
    const underSizedRowBlocksCommit = buildGeneratedLayoutCommit({
      topo: { source: underSizedRowBlocksSource },
      virtual: underSizedRowBlocksVirt,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'New topology',
      dcSpec: underSizedRowBlocksVirt.dc,
    });
    expect(underSizedRowBlocksCommit.synthesis.problems).toEqual(['needs 2 colos, the DC has 1 (1 × 1)']);
    expect(underSizedRowBlocksCommit.layout.assignments).toEqual([]);
    expect(underSizedRowBlocksCommit.nextSource).toBe(underSizedRowBlocksSource);

    const inlineFlowSource = prefilledSource.replace(
      'dc:\n  colo_rows: 2\n  colo_columns: 2\n  row_blocks: 4\n  tiles_per_row: 16\n  row_power_kw: 300',
      'dc: { colo_rows: 2, colo_columns: 2 }',
    );
    const inlineFlowCommit = buildGeneratedLayoutCommit({
      topo: { source: inlineFlowSource },
      virtual: parseVirtual(inlineFlowSource),
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'New topology',
      dcSpec: { coloPowerKw: 100 },
    });
    expect(inlineFlowCommit.nextSource).toContain('dc: { colo_power_kw: 100 }\n');
  });

  it('co-locates (t0 + fh0) and (t1 + fh1) into 4 shared racks with 1 cross-rack trunk when multiple tiers share one multi-device rack design', () => {
    const swDev = makeSw400();
    const housingDev = device({
      id: 'fh-2u-mpo8',
      name: '2RU 96x MPO-8 Fiber Housing',
      category: 'patch-panel',
      height: { units: 2 },
      depthMm: 0,
      weightKg: 0,
      ports: [
        portGroup({
          id: 'fc1',
          label: 'Front C1',
          formFactor: 'MPO-8',
          count: 24,
          speedGbps: 0,
          lanes: 8,
          rows: 6,
          fill: 'row-major',
          bottomUp: true,
          subPorts: 4,
          firstNumber: 1,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const switchRack = rackDesign({
      id: 'structured-rack',
      name: 'Structured Switch Rack',
      templateId: 'network-42ru-600',
      abbr: 'ASR',
      placements: [
        newPlacement('sw1', swDev.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('fh1', housingDev.id, 'FH1', { kind: 'rack', position: 37, face: 'front' }),
      ],
    });
    const rackDesigns = [switchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = library({ devices: [swDev, housingDev] });

    const source = [
      'schema: dc-lab/topology@1',
      'name: structured-fabric',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 2',
      `    device_type: ${swDev.id}`,
      '    ports:',
      '      up:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  fh0:',
      '    role: patch-panel',
      '    count: 2',
      `    device_type: ${housingDev.id}`,
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      '',
      '  t1:',
      '    role: leaf',
      '    count: 2',
      `    device_type: ${swDev.id}`,
      '    ports:',
      '      down:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  fh1:',
      '    role: patch-panel',
      '    count: 2',
      `    device_type: ${housingDev.id}`,
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      '',
      'topo:',
      '  - name: t0-fh0',
      '    from: { group: t0,  ports: up }',
      '    to:   { group: fh0, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '',
      '  - name: t1-fh1',
      '    from: { group: t1,  ports: down }',
      '    to:   { group: fh1, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '',
      '  - name: fh0-fh1',
      '    from: { group: fh0, ports: rear }',
      '    to:   { group: fh1, ports: rear }',
      '    pattern: { type: mesh, per_pair: 2 }',
      '    cable: mpo8-160f-trunk-smf',
    ].join('\n');

    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);

    const html = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'structured-fabric', source }}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    expect(html).not.toContain('placing excess groups in dedicated racks');
    expect(html).not.toContain('Shared (t0 + fh1)');
    expect(html).toContain('Shared (t0 + fh0)');
    expect(html).toContain('Shared (t1 + fh1)');
    expect(html).toContain('<div class="stat-label">Total racks</div><div class="stat-value">4</div>');
    expect(html).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">1</div>');

    const commit = buildGeneratedLayoutCommit({
      topo: { source },
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Structured Fabric',
    });

    expect(commit.synthesis.warnings).toEqual([]);
    expect(commit.layout.assignments).toHaveLength(4);
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, commit.layout).warnings).toEqual([]);

    const dcBom = buildDcBom(lib, designs, commit.layout);
    expect(dcBom.filter((l) => l.kind === 'rack' || l.kind === 'device').map((l) => [l.item, l.qty])).toEqual([
      ['Network Rack 42RU', 4],
      ['2RU 96x MPO-8 Fiber Housing', 4],
      ['32x400G QSFP-DD Switch', 4],
    ]);

    expect(parseVirtual(commit.nextSource).problems).toEqual([]);
    const evalRes = fromTopo.evaluatePhysicalTopoMapping(
      lib,
      designs,
      commit.layout,
      virtual,
      commit.synthesis.deviceLabels,
      commit.synthesis.mapping,
    );
    expect(evalRes.problems).toEqual([]);
  });

  it('defaults blank Colo columns or Colo rows to 1 when only one grid field is set and writes both keys back to YAML', async () => {
    const swDev = makeSw800();
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-42ru-600',
      abbr: 'SW',
      placements: [newPlacement('sw-1', swDev.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const rackDesigns = [switchRack];
    const lib = library({ devices: [swDev] });

    const source = [
      'schema: dc-lab/topology@1',
      'name: two-hall-grid',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 4',
      `    device_type: ${swDev.id}`,
      '    ports:',
      '      up: osfp{1-4}',
      'topo: []',
      '',
    ].join('\n');
    const topo: Topology = { id: 'two-hall-grid', source };
    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const { container } = await render(
      <GenerateLayoutDialog
        topo={topo}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={(c) => {
          confirmedCommit = c;
        }}
      />,
    );

    const findInputByAria = (aria: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

    const coloRowsInput = findInputByAria('Dialog colo rows');
    const coloColumnsInput = findInputByAria('Dialog colo columns');

    setInputValue(coloRowsInput, '2');
    expect(coloColumnsInput.value).toBe('');
    expect(container.textContent).not.toContain('dc.colo_rows and dc.colo_columns go together');
    expect(container.textContent).toContain('2 colos ×');
    expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);

    click(findButtonByText(container, 'Generate')!);
    expect(confirmedCommit).toBeDefined();
    expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
    expect(confirmedCommit!.layout.colos[1]!.x).toBe(confirmedCommit!.layout.colos[0]!.x);
    expect(confirmedCommit!.layout.colos[1]!.y).toBeGreaterThan(confirmedCommit!.layout.colos[0]!.y);
    const rowsOnlyParsed = parseVirtual(confirmedCommit!.nextSource);
    expect(rowsOnlyParsed.problems).toEqual([]);
    expect(rowsOnlyParsed.dc).toEqual({ coloRows: 2, coloColumns: 1 });

    confirmedCommit = undefined;
    setInputValue(coloRowsInput, '');
    setInputValue(coloColumnsInput, '2');
    expect(coloRowsInput.value).toBe('');
    expect(container.textContent).not.toContain('dc.colo_rows and dc.colo_columns go together');
    expect(container.textContent).toContain('2 colos ×');
    expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);

    click(findButtonByText(container, 'Generate')!);
    expect(confirmedCommit).toBeDefined();
    expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
    expect(confirmedCommit!.layout.colos[1]!.x).toBeGreaterThan(confirmedCommit!.layout.colos[0]!.x);
    expect(confirmedCommit!.layout.colos[1]!.y).toBe(confirmedCommit!.layout.colos[0]!.y);
    const colsOnlyParsed = parseVirtual(confirmedCommit!.nextSource);
    expect(colsOnlyParsed.problems).toEqual([]);
    expect(colsOnlyParsed.dc).toEqual({ coloRows: 1, coloColumns: 2 });

    setInputValue(coloRowsInput, '0');
    expect(findButtonByText(container, 'Generate')!.disabled).toBe(true);
    expect(container.textContent).toContain('must be positive integers');

    confirmedCommit = undefined;
    setInputValue(coloRowsInput, '');
    setInputValue(coloColumnsInput, '');
    expect(findButtonByText(container, 'Generate')!.disabled).toBe(false);
    click(findButtonByText(container, 'Generate')!);
    expect(confirmedCommit).toBeDefined();
    expect(confirmedCommit!.layout.colos).toHaveLength(1);
    expect(topoDoc(confirmedCommit!.nextSource).dc).toBeUndefined();
  });
});
