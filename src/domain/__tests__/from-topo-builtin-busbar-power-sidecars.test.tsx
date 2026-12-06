import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import {
  buildGeneratedLayoutCommit,
  GenerateLayoutDialog,
} from '../../features/topo/generate-layout-dialog';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { floorWarnings } from '../layout/floor-plan';
import {
  designNeedsPowerSidecar,
  isBusbarFedDevice,
  synthesizeDcLayoutFromTopo,
} from '../layout/from-topo';
import { infraGroups } from '../layout/infra';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DesignLookup } from '../layout/tiles';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { parseVirtual, type Topology } from '../topo/virtual';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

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

describe('Generate DC Layout Power Rack sidecars for built-in busbar-fed GPU trays and switches', () => {
  it('sizes, places, and binds Power Sidecar alongside CDU Sidecars for built-in busbar GPU trays across topo.canvas.toolbar, layout.canvas.viewport, and layout.right.bom-metrics', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    const computeRack: RackDesign = {
      ...newDesign('compute-rack', 'Compute Rack', 'mgx-48ru', 'GPU'),
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu-${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, {
          kind: 'rack',
          position: i + 1,
          face: 'front',
        }),
      ),
    };
    const switchRack: RackDesign = {
      ...newDesign('switch-rack', 'Switch Rack', 'network-48ru-600', 'TOR'),
      placements: [
        newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const powerSidecar: RackDesign = {
      ...newDesign('power-sidecar', 'Power Sidecar', 'power-rack-48ru', 'PWR'),
      placements: [
        newPlacement('ps-1', 'power-shelf-mgx-110kw', 'PS1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
        newPlacement('ps-2', 'power-shelf-mgx-110kw', 'PS2', {
          kind: 'rack',
          position: 4,
          face: 'front',
        }),
      ],
    };
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar', 'CDU'),
      placements: [
        newPlacement('cdu-1', 'cdu-in-row-sidecar-110kw', 'CDU1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };

    const rackDesigns = [computeRack, switchRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-busbar-pod',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    ports:',
      '      nic: be1',
      '',
      '  t0:',
      '    role: tor',
      '    count: 1',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      down: etp{1-16}',
      '',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo: Topology = {
      id: 'acme-busbar-pod',
      source,
    };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

    // 1. GenerateLayoutDialog (topo.canvas.toolbar) previews Total racks = 6 (2 GPU + 1 TOR + 2 CDU + 1 PWR).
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

    // 2. Commit layout and check R02 placement, serves bindings, warnings, and BOM quantities.
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'acme-busbar-pod',
    });
    const { layout } = commit;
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
    expect(pwrRacks[0].serves).toEqual(gpuIds);
    expect(cduRacks[0].serves).toEqual(gpuIds);
    expect(cduRacks[1].serves).toEqual(gpuIds);

    expect(infraGroups(lib, designs, layout, 'power')).toMatchObject([
      {
        role: 'power',
        infraIds: [pwrRacks[0].id],
        itIds: gpuIds,
        capacityKw: 219.6,
        loadKw: 118.4,
        ok: true,
      },
    ]);

    // 3. layout.canvas.viewport renders PWR on the floorplan and highlights both served GPU racks when selected.
    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [pwrRacks[0].id] }}
        onSelect={() => {}}
      />,
    );
    expect(canvasHtml).toContain('>PWR<');
    expect([...canvasHtml.matchAll(/stroke-dasharray="120 80"/g)]).toHaveLength(2);

    // 4. layout.right.bom-metrics lists Power + CDU groups and includes Power Rack 48RU (Qty 1) & 3RU 110kW Power Shelf (Qty 2) in DC BOM.
    const summaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={layout} />,
    );
    expect(summaryHtml).toContain(`Power ${pwrRacks[0].label}`);
    expect(summaryHtml).toContain(`CDU ${cduRacks[0].label} + ${cduRacks[1].label}`);
    expect(summaryHtml).toContain(gpuLabels.join(', '));
    expect(summaryHtml).toContain('219.6 / 118.4 kW');
    expect(summaryHtml).toContain('220.0 / 118.4 kW');

    const bom = buildDcBom(lib, designs, layout);
    const qtyByItem = new Map(bom.map((l) => [l.item, l.qty]));
    expect(qtyByItem.get('Power Rack 48RU')).toBe(1);
    expect(qtyByItem.get('3RU 110kW Power Shelf')).toBe(2);
    expect(qtyByItem.get('CDU Sidecar Rack 48RU (in-row)')).toBe(2);
    expect(qtyByItem.get('In-Row Liquid-to-Air CDU Sidecar 110kW')).toBe(2);
    expect(qtyByItem.get('MGX Rack 48RU')).toBe(2);
    expect(qtyByItem.get('1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)')).toBe(16);
  });

  it('recognizes all built-in busbar-fed GPU trays and busbar switches while keeping AC cord-fed IT racks, suppliers, cooling units, and passive panels excluded', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    const builtinBusbarIds = [
      'gpu-tray-1ru-lc-4x400g',
      'gpu-tray-1ru-lc-4x800g',
      'gpu-tray-1ru-lc-4x1600g',
      'scaleup-switch-tray-1ru-lc',
      'switch-48x1g-4x100g-mgmt-dc',
      'switch-64x1600g-osfp',
      'switch-72x1600g-osfp-lc',
    ] as const;

    for (const id of builtinBusbarIds) {
      const dev = lib.devices.get(id)!;
      expect(dev, id).toBeDefined();
      expect(dev.psus, id).toBeUndefined();
      expect(isBusbarFedDevice(dev), id).toBe(true);

      const rack: RackDesign = {
        ...newDesign(`rack-${id}`, `Rack ${id}`, 'mgx-48ru', 'BB'),
        placements: [
          newPlacement('d1', id, 'D1', { kind: 'rack', position: 1, face: 'front' }),
        ],
      };
      expect(designNeedsPowerSidecar(lib, rack), id).toBe(true);
    }

    const nonBusbarIds = [
      'server-2u-2s',
      'gpu-server-8ru-4x800g',
      'switch-64x800g-osfp',
      'switch-64x800g-osfp-4psu',
      'switch-72x1600g-osfp',
      'switch-32x800g-osfp',
      'switch-48x1g-4x100g-mgmt',
      'switch-48x1g-mgmt',
      'console-server-48',
      'pdu-vertical-3ph',
      'pdu-horizontal-2ru-3ph',
      'power-shelf-mgx-110kw',
      'power-shelf-mgx-33kw',
      'cdu-in-rack-7kw',
      'cdu-in-row-sidecar-110kw',
      'fiber-housing-2ru-144xmpo8',
      'blanking-panel',
      'reserved',
    ] as const;

    for (const id of nonBusbarIds) {
      const dev = lib.devices.get(id)!;
      expect(dev, id).toBeDefined();
      expect(isBusbarFedDevice(dev), id).toBe(false);
    }

    // Air-cooled busbar management switch in a standard 48RU rack gets a Power Sidecar and zero CDU Sidecars.
    const mgmtBusbarRack: RackDesign = {
      ...newDesign('mgmt-bb-rack', 'Busbar Mgmt Rack', 'network-48ru-600', 'MGB'),
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`m-${i + 1}`, 'switch-48x1g-4x100g-mgmt-dc', `M${i + 1}`, {
          kind: 'rack',
          position: i + 1,
          face: 'front',
        }),
      ),
    };
    const pwrSidecar: RackDesign = {
      ...newDesign('pwr-33', 'Power Sidecar 33kW', 'power-rack-48ru', 'PWR'),
      placements: [
        newPlacement('ps-1', 'power-shelf-mgx-33kw', 'PS1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-110', 'CDU Sidecar 110kW', 'cdu-rack-sidecar', 'CDU'),
      placements: [
        newPlacement('cdu-1', 'cdu-in-row-sidecar-110kw', 'CDU1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const mgmtTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: mgmt-busbar-only',
        'device_set_groups:',
        '  mgmt_sw:',
        '    role: tor',
        '    count: 8',
        '    device_type: switch-48x1g-4x100g-mgmt-dc',
        '    ports:',
        '      up: qsfp1',
        'topo: []',
      ].join('\n'),
    );
    const mgmtDesigns = [mgmtBusbarRack, pwrSidecar, cduSidecar];
    const mgmtLookup: DesignLookup = (id) => mgmtDesigns.find((d) => d.id === id);
    const mgmtRes = synthesizeDcLayoutFromTopo({
      topo: mgmtTopo,
      rackDesigns: mgmtDesigns,
      lib,
    });
    expect(mgmtRes.layout.assignments.filter((a) => a.designId === 'pwr-33')).toHaveLength(1);
    expect(mgmtRes.layout.assignments.filter((a) => a.designId === 'cdu-110')).toHaveLength(0);
    expect(computeDcMetrics(lib, mgmtLookup, mgmtRes.layout).warnings).toEqual([]);
  });

  it('skips Power Sidecar when in-rack power shelves cover busbar load, but inserts it when shelves are undersized, when only AC PDUs exist, or when optics power a 0W-base busbar chassis', () => {
    const zeroBaseBusbarSw = {
      ...BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'switch-64x1600g-osfp')!,
      id: 'custom-busbar-sw-0w',
      name: 'Custom Busbar Switch (Optic-Powered)',
      power: { typicalW: 0, maxW: 0 },
    };
    const ratedOptic = {
      ...BUILTIN_CATALOG_FOR_TESTS.optics.find((o) => o.id === 'osfp-1600g-2xdr4')!,
      id: 'custom-osfp-1600g-30w',
      name: '1.6T OSFP 2xDR4 30W',
      powerW: 30,
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [zeroBaseBusbarSw],
      optics: [ratedOptic],
    });

    const pwrSidecar: RackDesign = {
      ...newDesign('pwr-220', 'Power Sidecar', 'power-rack-48ru', 'PWR'),
      placements: [
        newPlacement('ps-1', 'power-shelf-mgx-110kw', 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('ps-2', 'power-shelf-mgx-110kw', 'PS2', { kind: 'rack', position: 4, face: 'front' }),
      ],
    };

    // 1. Self-powered MGX rack (8 GPU trays = 59.2 kW max, 1 × 110 kW power shelf = 109.8 kW >= 59.2 kW) -> 0 Power Sidecars.
    const selfPoweredCompute: RackDesign = {
      ...newDesign('cmp-self', 'Self-Powered Compute Rack', 'mgx-48ru', 'GPU'),
      placements: [
        newPlacement('ps-inrack', 'power-shelf-mgx-110kw', 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, {
            kind: 'rack',
            position: 4 + i,
            face: 'front',
          }),
        ),
      ],
    };
    expect(designNeedsPowerSidecar(lib, selfPoweredCompute)).toBe(false);

    const selfTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: self-powered-mgx',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 16',
        '    device_type: gpu-tray-1ru-lc-4x800g',
        '    ports:',
        '      nic: be1',
        'topo: []',
      ].join('\n'),
    );
    const selfRes = synthesizeDcLayoutFromTopo({
      topo: selfTopo,
      rackDesigns: [selfPoweredCompute, pwrSidecar],
      lib,
    });
    expect(selfRes.layout.assignments.filter((a) => a.designId === 'pwr-220')).toHaveLength(0);

    // 2. Undersized in-rack power shelf (8 GPU trays = 59.2 kW max, 1 × 33 kW power shelf = 33.0 kW < 59.2 kW) -> needs Power Sidecar.
    const underPoweredCompute: RackDesign = {
      ...newDesign('cmp-under', 'Under-Powered Compute Rack', 'mgx-48ru', 'GPU'),
      placements: [
        newPlacement('ps-small', 'power-shelf-mgx-33kw', 'PS1', { kind: 'rack', position: 1, face: 'front' }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, {
            kind: 'rack',
            position: 2 + i,
            face: 'front',
          }),
        ),
      ],
    };
    expect(designNeedsPowerSidecar(lib, underPoweredCompute)).toBe(true);

    // 3. Hybrid MGX rack with AC vertical PDUs (69.2 kW >= 59.2 kW) in PDU bays and 0 power shelves -> AC PDUs do NOT satisfy 48V busbar load.
    const acPduOnlyHybrid: RackDesign = {
      ...newDesign('cmp-acpdu', 'Hybrid Rack With AC PDUs Only', 'mgx-48ru-pdu-sidepods', 'GPU'),
      placements: [
        newPlacement('pdu-l', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', 'pdu-vertical-3ph', 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`g-${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, {
            kind: 'rack',
            position: 1 + i,
            face: 'front',
          }),
        ),
      ],
    };
    expect(designNeedsPowerSidecar(lib, acPduOnlyHybrid)).toBe(true);

    // 4. Custom busbar switch with 0W base chassis power populated with 30W OSFP optics -> needs Power Sidecar.
    const opticPoweredBusbarRack: RackDesign = {
      ...newDesign('sw-optic-bb', 'Optic-Powered Busbar Switch Rack', 'mgx-48ru', 'SWB'),
      placements: [
        {
          ...newPlacement('sw-1', 'custom-busbar-sw-0w', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: {
            osfp: { mode: '2x800G', reach: '2xDR4', opticId: 'custom-osfp-1600g-30w' },
          },
        },
      ],
    };
    expect(designNeedsPowerSidecar(lib, opticPoweredBusbarRack)).toBe(true);
  });
});
