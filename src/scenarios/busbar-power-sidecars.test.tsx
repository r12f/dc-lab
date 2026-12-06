import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import { newLayout } from '../domain/layout/factory';
import { floorWarnings } from '../domain/layout/floor-plan';
import { designNeedsPowerSidecar, isBusbarFedDevice, synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { infraGroups } from '../domain/layout/infra';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import type { DesignLookup } from '../domain/layout/tiles';
import { parseVirtual, type Topology } from '../domain/topo/virtual';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../features/layout/layout-canvas';
import type { LayoutEditor } from '../features/layout/use-layout-editor';
import { buildGeneratedLayoutCommit, GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { device, library, portGroup, rackDesign } from '../test/builders';

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

describe('Busbar-fed power rack sidecar sizing, placement, and bindings', () => {
  const busbarGpuTray = device({
    id: 'gpu-tray-lc',
    name: '1RU Liquid-Cooled GPU Compute Tray',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 6200, maxW: 7400 },
    psus: undefined,
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const acSwitch = device({
    id: 'sw-ac-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
    ports: [portGroup({ id: 'etp', formFactor: 'OSFP', count: 32, speedGbps: 800, lanes: 8 })],
  });
  const busbarMgmtSwitch = device({
    id: 'sw-mgmt-busbar',
    name: 'Busbar OOB Management Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 120, maxW: 200 },
    psus: undefined,
    ports: [portGroup({ id: 'qsfp', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
  });
  const powerShelf110 = device({
    id: 'ps-110kw',
    name: '3RU 110kW Power Shelf',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    psus: { count: 6, inlet: 'Busbar', ratedW: 18_300, layout: 'row' },
  });
  const powerShelf33 = device({
    id: 'ps-33kw',
    name: '1RU 33kW Power Shelf',
    category: 'power-shelf',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0, capacityW: 33_000 },
    psus: { count: 6, inlet: 'Busbar', ratedW: 5_500, layout: 'row' },
  });
  const cdu110 = device({
    id: 'cdu-110kw',
    name: 'In-Row CDU Sidecar 110kW',
    category: 'cdu',
    height: { units: 48 },
    power: { typicalW: 0, maxW: 0 },
    cooling: { capacityKw: 110, pumpW: 0 },
  });
  const acPdu = device({
    id: 'pdu-0u-3ph',
    name: '0U 3-Phase Vertical PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
  });

  it('sizes, places, and binds Power Sidecar alongside CDU Sidecars across GenerateLayoutDialog, LayoutCanvas, DcSummaryPanel, and DC BOM', () => {
    const lib = library({ devices: [busbarGpuTray, acSwitch, powerShelf110, cdu110] });

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: 'mgx-48ru',
      abbr: 'GPU',
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu-${i + 1}`, busbarGpuTray.id, `GPU${i + 1}`, { kind: 'rack', position: i + 1, face: 'front' }),
      ),
    });
    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-48ru-600',
      abbr: 'TOR',
      placements: [newPlacement('sw-1', acSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const powerSidecar = rackDesign({
      id: 'power-sidecar',
      name: 'Power Sidecar',
      templateId: 'power-rack-48ru',
      abbr: 'PWR',
      placements: [
        newPlacement('ps-1', powerShelf110.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('ps-2', powerShelf110.id, 'PS2', { kind: 'rack', position: 4, face: 'front' }),
      ],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: 'cdu-rack-sidecar',
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cdu110.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });

    const rackDesigns = [computeRack, switchRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-busbar-pod',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      `    device_type: ${busbarGpuTray.id}`,
      '    ports:',
      '      nic: be1',
      '  t0:',
      '    role: tor',
      '    count: 1',
      `    device_type: ${acSwitch.id}`,
      '    ports:',
      '      down: etp{1-16}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo: Topology = { id: 'acme-busbar-pod', source };
    const virtual = parseVirtual(source, topo.id);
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
    expect(dialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">6</div>');

    const { layout } = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'acme-busbar-pod',
    });
    expect(floorWarnings(layout)).toEqual([]);
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBe(6);

    const pwrRacks = layout.assignments.filter((a) => a.designId === 'power-sidecar');
    const cduRacks = layout.assignments.filter((a) => a.designId === 'cdu-sidecar');
    const gpuRacks = layout.assignments.filter((a) => a.designId === 'compute-rack');
    const torRacks = layout.assignments.filter((a) => a.designId === 'switch-rack');
    expect(pwrRacks).toHaveLength(1);
    expect(cduRacks).toHaveLength(2);
    expect(gpuRacks).toHaveLength(2);
    expect(torRacks).toHaveLength(1);

    const gpuIds = gpuRacks.map((a) => a.id);
    const gpuLabels = gpuRacks.map((a) => a.label);
    expect(pwrRacks[0]!.serves).toEqual(gpuIds);
    expect(cduRacks[0]!.serves).toEqual(gpuIds);
    expect(cduRacks[1]!.serves).toEqual(gpuIds);

    expect(infraGroups(lib, designs, layout, 'power')).toMatchObject([
      {
        role: 'power',
        infraIds: [pwrRacks[0]!.id],
        itIds: gpuIds,
        capacityKw: 219.6,
        loadKw: 118.4,
        ok: true,
      },
    ]);

    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [pwrRacks[0]!.id] }}
        onSelect={() => {}}
      />,
    );
    expect(canvasHtml).toContain('>PWR<');
    expect([...canvasHtml.matchAll(/stroke-dasharray="120 80"/g)]).toHaveLength(2);

    const summaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(summaryHtml).toContain(`Power ${pwrRacks[0]!.label}`);
    expect(summaryHtml).toContain(`CDU ${cduRacks[0]!.label} + ${cduRacks[1]!.label}`);
    expect(summaryHtml).toContain(gpuLabels.join(', '));
    expect(summaryHtml).toContain('219.6 / 118.4 kW');
    expect(summaryHtml).toContain('220.0 / 118.4 kW');

    const bom = buildDcBom(lib, designs, layout);
    const qtyByItem = new Map(bom.map((l) => [l.item, l.qty]));
    expect(qtyByItem.get('Power Rack 48RU')).toBe(1);
    expect(qtyByItem.get(powerShelf110.name)).toBe(2);
    expect(qtyByItem.get('CDU Sidecar Rack 48RU (in-row)')).toBe(2);
    expect(qtyByItem.get(cdu110.name)).toBe(2);
    expect(qtyByItem.get('MGX Rack 48RU')).toBe(2);
    expect(qtyByItem.get(busbarGpuTray.name)).toBe(16);
  });

  it('classifies busbar-fed vs AC/supplier/cooling/passive/filler devices and gives air-cooled busbar racks a Power Sidecar with zero CDU sidecars', () => {
    const acServer = device({ id: 'srv-ac', category: 'server', psus: { count: 2, inlet: 'C14', ratedW: 1200 } });
    const patchPanel = device({ id: 'pp-passive', category: 'patch-panel' });
    const blanking = device({ id: 'bp-filler', category: 'blanking-panel' });
    const lib = library({
      devices: [busbarGpuTray, busbarMgmtSwitch, acServer, acSwitch, acPdu, powerShelf33, cdu110, patchPanel, blanking],
    });

    for (const dev of [busbarGpuTray, busbarMgmtSwitch]) {
      expect(isBusbarFedDevice(dev), dev.id).toBe(true);
      const rack = rackDesign({
        id: `rack-${dev.id}`,
        templateId: 'mgx-48ru',
        placements: [newPlacement('d1', dev.id, 'D1', { kind: 'rack', position: 1, face: 'front' })],
      });
      expect(designNeedsPowerSidecar(lib, rack), dev.id).toBe(true);
    }

    for (const dev of [acServer, acSwitch, acPdu, powerShelf33, cdu110, patchPanel, blanking]) {
      expect(isBusbarFedDevice(dev), dev.id).toBe(false);
    }

    const mgmtBusbarRack = rackDesign({
      id: 'mgmt-bb-rack',
      name: 'Busbar Mgmt Rack',
      templateId: 'network-48ru-600',
      abbr: 'MGB',
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`m-${i + 1}`, busbarMgmtSwitch.id, `M${i + 1}`, { kind: 'rack', position: i + 1, face: 'front' }),
      ),
    });
    const pwrSidecar = rackDesign({
      id: 'pwr-33',
      name: 'Power Sidecar 33kW',
      templateId: 'power-rack-48ru',
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf33.id, 'PS1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-110',
      name: 'CDU Sidecar 110kW',
      templateId: 'cdu-rack-sidecar',
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cdu110.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const mgmtTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: mgmt-busbar-only',
        'device_set_groups:',
        '  mgmt_sw:',
        '    role: tor',
        '    count: 8',
        `    device_type: ${busbarMgmtSwitch.id}`,
        '    ports:',
        '      up: qsfp1',
        'topo: []',
      ].join('\n'),
    );
    const mgmtDesigns = [mgmtBusbarRack, pwrSidecar, cduSidecar];
    const mgmtLookup: DesignLookup = (id) => mgmtDesigns.find((d) => d.id === id);
    const mgmtRes = synthesizeDcLayoutFromTopo({ topo: mgmtTopo, rackDesigns: mgmtDesigns, lib });
    expect(mgmtRes.layout.assignments.filter((a) => a.designId === 'pwr-33')).toHaveLength(1);
    expect(mgmtRes.layout.assignments.filter((a) => a.designId === 'cdu-110')).toHaveLength(0);
    expect(computeDcMetrics(lib, mgmtLookup, mgmtRes.layout).warnings).toEqual([]);
  });

  it('skips Power Sidecar when in-rack power shelves cover busbar load, and inserts it when shelves are undersized, only AC PDUs exist, or optics power a 0W-base busbar switch', () => {
    const zeroBaseBusbarSw = device({
      id: 'custom-busbar-sw-0w',
      name: 'Custom Busbar Switch (Optic-Powered)',
      category: 'switch',
      power: { typicalW: 0, maxW: 0 },
      psus: undefined,
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 8,
          speedGbps: 1600,
          lanes: 8,
          breakoutModes: ['1x1600G', '2x800G'],
        }),
      ],
    });
    const ratedOptic = {
      ...structuredClone(BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-1600g-2xdr4')!),
      id: 'custom-osfp-1600g-30w',
      name: '1.6T OSFP 2xDR4 30W',
      powerW: 30,
    };
    const lib = library({
      devices: [busbarGpuTray, powerShelf110, powerShelf33, acPdu, zeroBaseBusbarSw],
      optics: [ratedOptic],
    });

    const pwrSidecar = rackDesign({
      id: 'pwr-220',
      name: 'Power Sidecar',
      templateId: 'power-rack-48ru',
      abbr: 'PWR',
      placements: [
        newPlacement('ps-1', powerShelf110.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('ps-2', powerShelf110.id, 'PS2', { kind: 'rack', position: 4, face: 'front' }),
      ],
    });

    const selfPoweredCompute: RackDesign = rackDesign({
      id: 'cmp-self',
      name: 'Self-Powered Compute Rack',
      templateId: 'mgx-48ru',
      abbr: 'GPU',
      placements: [
        newPlacement('ps-inrack', powerShelf110.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, busbarGpuTray.id, `GPU${i + 1}`, { kind: 'rack', position: 4 + i, face: 'front' }),
        ),
      ],
    });
    expect(designNeedsPowerSidecar(lib, selfPoweredCompute)).toBe(false);

    const selfTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: self-powered-mgx',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 16',
        `    device_type: ${busbarGpuTray.id}`,
        '    ports:',
        '      nic: be1',
        'topo: []',
      ].join('\n'),
    );
    const selfRes = synthesizeDcLayoutFromTopo({ topo: selfTopo, rackDesigns: [selfPoweredCompute, pwrSidecar], lib });
    expect(selfRes.layout.assignments.filter((a) => a.designId === 'pwr-220')).toHaveLength(0);

    const underPoweredCompute = rackDesign({
      id: 'cmp-under',
      name: 'Under-Powered Compute Rack',
      templateId: 'mgx-48ru',
      abbr: 'GPU',
      placements: [
        newPlacement('ps-small', powerShelf33.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, busbarGpuTray.id, `GPU${i + 1}`, { kind: 'rack', position: 2 + i, face: 'front' }),
        ),
      ],
    });
    expect(designNeedsPowerSidecar(lib, underPoweredCompute)).toBe(true);

    const acPduOnlyHybrid = rackDesign({
      id: 'cmp-acpdu',
      name: 'Hybrid Rack With AC PDUs Only',
      templateId: 'mgx-48ru-pdu-sidepods',
      abbr: 'GPU',
      placements: [
        newPlacement('pdu-l', acPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', acPdu.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, busbarGpuTray.id, `GPU${i + 1}`, { kind: 'rack', position: 1 + i, face: 'front' }),
        ),
      ],
    });
    expect(designNeedsPowerSidecar(lib, acPduOnlyHybrid)).toBe(true);

    const opticPoweredBusbarRack = rackDesign({
      id: 'sw-optic-bb',
      name: 'Optic-Powered Busbar Switch Rack',
      templateId: 'mgx-48ru',
      abbr: 'SWB',
      placements: [
        {
          ...newPlacement('sw-1', zeroBaseBusbarSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { mode: '2x800G', reach: '2xDR4', opticId: ratedOptic.id } },
        },
      ],
    });
    expect(designNeedsPowerSidecar(lib, opticPoweredBusbarRack)).toBe(true);
  });
});
