import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { TilePanel } from '../../features/layout/tile-panel';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { duplicateElements } from '../layout/duplicate';
import { newLayout } from '../layout/factory';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { infraGroups, infraWarnings, servedRacks } from '../layout/infra';
import { computeDcMetrics } from '../layout/metrics';
import { removeAssignments } from '../layout/remove';
import type { DesignLookup } from '../layout/tiles';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { parseVirtual, TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';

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

function checkedLabelsInHtml(html: string): string[] {
  return [...html.matchAll(/<label[^>]*>\s*<input type="checkbox"([^>]*)\/>\s*([^<]+)<\/label>/g)]
    .filter((m) => /\bchecked=/.test(m[1]))
    .map((m) => m[2].trim());
}

describe('synthesizeDcLayoutFromTopo multi-sidecar CDU and Power row serves pooling', () => {
  it('binds every CDU sidecar in a row to all liquid-cooled IT racks in that row and keeps remaining racks accounted for on edit or delete', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const computeRack: RackDesign = {
      ...newDesign('compute-rack', 'Compute Rack', 'network-48ru-600', 'GPU'),
      placements: [1, 2, 3, 4].map((u) =>
        newPlacement(`gpu-${u}`, 'gpu-tray-1ru-lc-4x800g', `GPU${u}`, {
          kind: 'rack',
          position: u,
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
    const rackDesigns = [computeRack, switchRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'topology: acme-pod',
      'version: 1',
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
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    ports:',
      '      nic: be1',
      '  t0:',
      '    role: tor',
      '    count: 1',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      down: osfp{1-16}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-800g',
    ].join('\n');

    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'acme-pod',
      name: 'Acme Pod',
      source,
    };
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

    // 1. Both 1st and 2nd CDU sidecars list all 4 liquid-cooled GPU racks (excluding air-cooled TOR) via distinct arrays.
    expect(firstCdu.serves).toEqual(gpuIds);
    expect(secondCdu.serves).toEqual(gpuIds);
    expect(firstCdu.serves).not.toBe(secondCdu.serves);
    expect(servedRacks(lib, designs, layout, secondCdu).map((a) => a.label)).toEqual(gpuLabels);

    // 2. Selecting the 2nd CDU sidecar in layout.right.inspector checks all 4 GPU racks (not just R01-01) and leaves TOR unchecked.
    const secondInspectorHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [secondCdu.id] }}
        onSelect={() => {}}
      />,
    );
    expect(checkedLabelsInHtml(secondInspectorHtml)).toEqual(gpuLabels.map((lbl) => `${lbl} · R01`));
    expect(secondInspectorHtml).toContain('Group (2 racks) cooling 220.0 kW vs IT max 118.4 kW');

    // Canvas marks all 4 served GPU racks with dashed rings when the 2nd CDU sidecar is selected.
    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [secondCdu.id] }}
        onSelect={() => {}}
      />,
    );
    const dashedServedRings = [...canvasHtml.matchAll(/stroke-dasharray="120 80"/g)];
    expect(dashedServedRings).toHaveLength(4);

    // Initial DC totals report one pooled 220.0 / 118.4 kW CDU group with zero warnings.
    expect(computeDcMetrics(lib, designs, layout).warnings).toEqual([]);
    const initialSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={layout} />,
    );
    expect(initialSummaryHtml).toContain(`CDU ${firstCdu.label} + ${secondCdu.label}`);
    expect(initialSummaryHtml).toContain(gpuLabels.join(', '));
    expect(initialSummaryHtml).toContain('220.0 / 118.4 kW');

    // 3. Deleting the 1st CDU sidecar keeps all 4 liquid-cooled GPU racks accounted for on the 2nd CDU sidecar and flags 110.00 kW < 118.40 kW!
    const afterDeleteFirstCdu = removeAssignments(layout, [firstCdu.id]);
    const metricsAfterFirstDeleted = computeDcMetrics(lib, designs, afterDeleteFirstCdu);
    expect(metricsAfterFirstDeleted.warnings).toContain(
      `${secondCdu.label}: cooling 110.00 kW < 118.40 kW max of ${gpuLabels.join(', ')}`,
    );
    const summaryAfterFirstDeleted = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={afterDeleteFirstCdu} />,
    );
    expect(summaryAfterFirstDeleted).toContain(`CDU ${secondCdu.label}`);
    expect(summaryAfterFirstDeleted).toContain(gpuLabels.join(', '));
    expect(summaryAfterFirstDeleted).toContain('110.0 / 118.4 kW');
    expect(summaryAfterFirstDeleted).toMatch(/<tr class="warn"><td>CDU /);

    // Symmetric: deleting the 2nd CDU sidecar likewise flags 110.00 kW < 118.40 kW on the 1st CDU sidecar.
    const afterDeleteSecondCdu = removeAssignments(layout, [secondCdu.id]);
    expect(computeDcMetrics(lib, designs, afterDeleteSecondCdu).warnings).toContain(
      `${firstCdu.label}: cooling 110.00 kW < 118.40 kW max of ${gpuLabels.join(', ')}`,
    );

    // 4. Deleting the 1st GPU rack prunes it cleanly from both CDU sidecars without reverting the 2nd CDU to `undefined` (which would include the air-cooled TOR).
    const afterDeleteFirstGpu = removeAssignments(layout, [gpus[0].id]);
    const remainingGpuIds = gpuIds.slice(1);
    expect(afterDeleteFirstGpu.assignments.find((a) => a.id === firstCdu.id)?.serves).toEqual(remainingGpuIds);
    expect(afterDeleteFirstGpu.assignments.find((a) => a.id === secondCdu.id)?.serves).toEqual(remainingGpuIds);
    expect(infraGroups(lib, designs, afterDeleteFirstGpu, 'cdu')).toMatchObject([
      {
        infraIds: [firstCdu.id, secondCdu.id],
        itIds: remainingGpuIds,
        capacityKw: 220,
        loadKw: 88.8,
        ok: true,
      },
    ]);

    // 5. Editing `Serves` on the 1st CDU sidecar (unchecking R01-01, or partitioning left/right halves) never strands remaining GPU racks.
    const afterUncheckFirstOnCdu1: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) =>
        a.id === firstCdu.id ? { ...a, serves: gpuIds.slice(1) } : a,
      ),
    };
    expect(infraGroups(lib, designs, afterUncheckFirstOnCdu1, 'cdu')).toMatchObject([
      {
        infraIds: [firstCdu.id, secondCdu.id],
        itIds: [...gpuIds.slice(1), gpuIds[0]],
        capacityKw: 220,
        loadKw: 118.4,
        ok: true,
      },
    ]);

    // Partitioning left half (first 2 GPU racks) on 1st CDU and right half (last 2 GPU racks) on 2nd CDU forms two clean 59.2 / 110.0 kW groups.
    const partitioned: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) => {
        if (a.id === firstCdu.id) return { ...a, serves: gpuIds.slice(0, 2) };
        if (a.id === secondCdu.id) return { ...a, serves: gpuIds.slice(2) };
        return a;
      }),
    };
    expect(infraWarnings(lib, designs, partitioned)).toEqual([]);
    expect(infraGroups(lib, designs, partitioned, 'cdu')).toMatchObject([
      { infraIds: [firstCdu.id], itIds: gpuIds.slice(0, 2), capacityKw: 110, loadKw: 59.2, ok: true },
      { infraIds: [secondCdu.id], itIds: gpuIds.slice(2), capacityKw: 110, loadKw: 59.2, ok: true },
    ]);

    // 6. Duplicating the row remaps both CDU sidecars in the copied row to all 4 copied GPU racks.
    const duplicated = duplicateElements(layout, 'row', [layout.colos[0]!.rows[0]!.id]);
    const copiedRowId = duplicated.ids[0];
    const copiedCdus = duplicated.layout.assignments.filter(
      (a) => a.rowId === copiedRowId && a.designId === 'cdu-sidecar',
    );
    const copiedGpuIds = duplicated.layout.assignments
      .filter((a) => a.rowId === copiedRowId && a.designId === 'compute-rack')
      .map((a) => a.id);
    expect(copiedCdus).toHaveLength(2);
    expect(copiedCdus[0].serves).toEqual(copiedGpuIds);
    expect(copiedCdus[1].serves).toEqual(copiedGpuIds);
  });

  it('binds 2nd+ Power Rack and 3rd+ CDU sidecars in a row to all row target IT racks and flags supply/cooling deficits when 1st sidecar is deleted', () => {
    const busbarNode = {
      ...SHIPPED_CATALOG.devices.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!,
      id: 'busbar-lc-node-1ou',
      name: '1OU Busbar Liquid-Cooled Compute Tray',
      height: { units: 1, system: 'OU' as const },
      power: { typicalW: 3500, maxW: 4000 },
      psus: { count: 2, inlet: 'Busbar' as const, ratedW: 0 },
    };
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProject(),
      devices: [busbarNode],
    });

    // 8 × 4.0 kW max = 32.0 kW max per compute rack (within orv3-44ou 33.0 kW rack limit).
    // 8 compute racks in 1 row = 256.0 kW max -> requires 3 × 109.8 kW Power Racks (329.4 kW) and 3 × 110 kW CDU Sidecars (330 kW).
    const busbarCompute: RackDesign = {
      ...newDesign('busbar-compute', 'Busbar Compute Rack', 'orv3-44ou', 'CMP'),
      placements: [1, 2, 3, 4, 5, 6, 7, 8].map((ou) =>
        newPlacement(`n-${ou}`, 'busbar-lc-node-1ou', `N${ou}`, {
          kind: 'rack',
          position: ou,
          face: 'front',
        }),
      ),
    };
    const acTorRack: RackDesign = {
      ...newDesign('ac-tor', 'AC Switch Rack', 'network-48ru-600', 'TOR'),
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
    const rackDesigns = [busbarCompute, acTorRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const topo = parseVirtual(
      [
        'topology: acme-busbar-row',
        'version: 1',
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
        '    device_type: busbar-lc-node-1ou',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 1',
        '    device_type: switch-64x800g-osfp',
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

    const res = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib,
    });

    const pwrRacks = res.layout.assignments.filter((a) => a.designId === 'power-sidecar');
    const cduRacks = res.layout.assignments.filter((a) => a.designId === 'cdu-sidecar');
    const cmpRacks = res.layout.assignments.filter((a) => a.designId === 'busbar-compute');
    expect(pwrRacks).toHaveLength(3);
    expect(cduRacks).toHaveLength(3);
    expect(cmpRacks).toHaveLength(8);

    const cmpIds = cmpRacks.map((a) => a.id);
    const cmpLabels = cmpRacks.map((a) => a.label);

    for (const pwr of pwrRacks) {
      expect(pwr.serves).toEqual(cmpIds);
    }
    expect(pwrRacks[0].serves).not.toBe(pwrRacks[1].serves);
    expect(pwrRacks[1].serves).not.toBe(pwrRacks[2].serves);

    for (const cdu of cduRacks) {
      expect(cdu.serves).toEqual(cmpIds);
    }
    expect(cduRacks[0].serves).not.toBe(cduRacks[1].serves);
    expect(cduRacks[1].serves).not.toBe(cduRacks[2].serves);

    // Inspector on 2nd Power sidecar checks all 8 busbar compute racks and leaves AC TOR unchecked.
    const secondPwrInspectorHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={res.layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [pwrRacks[1].id] }}
        onSelect={() => {}}
      />,
    );
    expect(checkedLabelsInHtml(secondPwrInspectorHtml)).toEqual(cmpLabels.map((lbl) => `${lbl} · R01`));
    expect(secondPwrInspectorHtml).toContain('Group (3 racks) supply 329.4 kW vs IT max 256.0 kW');

    expect(computeDcMetrics(lib, designs, res.layout).warnings).toEqual([]);

    // Deleting 1st Power sidecar and 1st CDU sidecar drops capacity from 3 -> 2 sidecars (219.6 kW / 220.0 kW < 256.0 kW)
    // and keeps all 8 compute racks accounted for on the surviving 2nd + 3rd sidecars!
    const afterDeleteFirstPair = removeAssignments(res.layout, [pwrRacks[0].id, cduRacks[0].id]);
    const warnings = computeDcMetrics(lib, designs, afterDeleteFirstPair).warnings;
    expect(warnings).toContain(
      `${pwrRacks[1].label} + ${pwrRacks[2].label}: supply 219.60 kW < 256.00 kW max of ${cmpLabels.join(', ')}`,
    );
    expect(warnings).toContain(
      `${cduRacks[1].label} + ${cduRacks[2].label}: cooling 220.00 kW < 256.00 kW max of ${cmpLabels.join(', ')}`,
    );
  });

  it('renders row-wide Power / CDU pooling (220.0 / 118.4 kW) and Qty 2 DC BOM in DcSummaryPanel for wide-row multi-pod stamps with row_position: ends', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const computeRack: RackDesign = {
      ...newDesign('compute-rack', 'Compute Rack', 'mgx-48ru', 'GPU'),
      placements: [1, 2, 3, 4].map((u) =>
        newPlacement(`gpu-${u}`, 'gpu-tray-1ru-lc-4x800g', `GPU${u}`, {
          kind: 'rack',
          position: u,
          face: 'front',
        }),
      ),
    };
    const torRack: RackDesign = {
      ...newDesign('tor-switch-rack', 'ToR Switch Rack', 'network-48ru-600', 'TOR'),
      placements: [
        newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const spineRack: RackDesign = {
      ...newDesign('spine-switch-rack', 'Spine Switch Rack', 'network-48ru-600', 'SPN'),
      placements: [1, 3].map((u, idx) =>
        newPlacement(`spn-${idx + 1}`, 'switch-64x800g-osfp', `SPN${idx + 1}`, {
          kind: 'rack',
          position: u,
          face: 'front',
        }),
      ),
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
    const rackDesigns = [computeRack, torRack, spineRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'topology: acme-wide-row',
      'version: 1',
      'dc:',
      '  tiles_per_row: 20',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    rack_design: compute-rack',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 8',
      '    device_type: switch-64x800g-osfp',
      '    rack_design: tor-switch-rack',
      '    row_position: ends',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: etp{1-4}',
      '      up: etp{5-6}',
      '  spine:',
      '    role: spine',
      '    count: 2',
      '    device_type: switch-64x800g-osfp',
      '    rack_design: spine-switch-rack',
      '    ports:',
      '      down: etp{1-8}',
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

    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'acme-wide-row',
      name: 'Acme Wide Row',
      source,
    };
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

    const summaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={commit.layout} />,
    );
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
