import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { planCable } from '../../domain/design/cable-assign';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import type { RackDesign } from '../../domain/design/types';
import type { ItemVariant } from '../../domain/items/types';
import { assignTiles, displayRackLabel } from '../../domain/layout/assign';
import { COLO_GAP_MM } from '../../domain/layout/colos';
import { coloPairTraces, estimateRackPairLengthM, planCrossCables } from '../../domain/layout/cross-cables';
import { newColo, newFacility, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import { buildDcBomGroups, computeDcMetrics } from '../../domain/layout/metrics';
import * as topoTraceMod from '../../domain/layout/topo-trace';
import type { Colo, DcLayout } from '../../domain/layout/types';
import { Library } from '../../domain/library/library';
import { parseVirtual } from '../../domain/topo/virtual';
import { usePreferences } from '../../state/preferences';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { loadExampleProject } from '../../test/examples';
import { cleanup, click, clickButton, findButtonByText, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { buildGeneratedLayoutCommit } from '../topo/generate-layout-dialog';
import { planPointToClient } from './plan-point';
import { setRowRenderListener } from './row-drawing';

const mountLayoutModule = (options: Parameters<typeof renderModule>[1]) =>
  renderModule(
    async () => {
      const { LayoutModule } = await import('./layout-module');
      return <LayoutModule />;
    },
    options,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  usePreferences.getState().resetPanes();
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
});

function makeOpticalRackFixture() {
  const frame = rackFrame({ id: 'net-42ru', units: 42, widthMm: 600, depthMm: 1200, heightMm: 2000 });
  const sw = device({
    id: 'sw-800',
    category: 'switch',
    power: { typicalW: 1000, maxW: 1400 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 12, speedGbps: 800, lanes: 8 })],
  });
  const srv = device({
    id: 'srv-800',
    category: 'server',
    power: { typicalW: 6800, maxW: 8000 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const lib = library({ devices: [sw, srv], racks: [frame] });

  let swRack: RackDesign = rackDesign({
    id: 'net-rack',
    name: 'Net Rack',
    templateId: frame.id,
    abbr: 'NET',
    placements: [
      newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      {
        ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DAC', cableId: 'dac-800g' } },
      },
    ],
    cables: [
      {
        id: 'c-inrack',
        mediaId: 'dac-800g',
        from: [{ placementId: 'srv1', portRef: 'be/1' }],
        to: [{ placementId: 'sw1', portRef: 'osfp/5' }],
        route: 'left',
        quantity: 1,
      },
    ],
  });
  swRack = {
    ...swRack,
    crossRack: toggleCrossRack(
      swRack,
      [1, 2, 3, 4].map((idx) => ({ placementId: 'sw1', portRef: `osfp/${idx}`, connector: 1 })),
      lib,
    ).crossRack,
  };
  const designs = (id: string) => (id === swRack.id ? swRack : undefined);
  return { frame, sw, srv, lib, swRack, designs };
}

function clickRackOnCanvas(container: FakeElement, label: string): void {
  const zoomBtn = container.querySelector('.zoom-level');
  if (zoomBtn && zoomBtn.textContent.trim() !== '100%') {
    click(zoomBtn);
  }
  const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === label)[0];
  expect(tile, `Expected canvas rack "${label}"`).toBeDefined();
  const svg = tile!.closest('svg')!;
  act(() => {
    tile!.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
  });
  act(() => {
    svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
  });
}

function clickColoInSidebar(container: FakeElement, coloName: string): void {
  const subItem = container.queryAll(
    (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes(coloName),
  )[0];
  expect(subItem, `Expected colo sidebar item "${coloName}"`).toBeDefined();
  click(subItem!);
}

function clickTopDcInSidebar(container: FakeElement, dcName: string): void {
  const row = container.queryAll(
    (el) =>
      el.classList.contains('sidebar-item') &&
      !el.classList.contains('sidebar-subitem') &&
      el.textContent.includes(dcName),
  )[0];
  expect(row, `Expected DC sidebar row "${dcName}"`).toBeDefined();
  click(row!);
}

function getCanvasTitle(container: FakeElement): string | undefined {
  const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0];
  return toolbar?.queryAll((el) => el.tagName === 'H2')[0]?.textContent;
}

function getActiveSidebarLabels(container: FakeElement): string[] {
  return container
    .queryAll((el) => el.classList.contains('sidebar-item') && el.classList.contains('active'))
    .map((el) => {
      const name = el.queryAll((c) => c.classList.contains('sidebar-item-name'))[0]?.textContent ?? '';
      return el.classList.contains('sidebar-subitem') ? `sub:${name}` : `dc:${name}`;
    });
}

function findInspectorInput(container: FakeElement, labelText: string): FakeElement {
  const lbl = container.queryAll(
    (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
  )[0];
  expect(lbl, `Expected inspector field "${labelText}"`).toBeDefined();
  return lbl!.queryAll((el) => el.tagName === 'INPUT')[0]!;
}

describe('LayoutModule interactive workflows', () => {
  it('reverts DC totals, DC BOM, and Export CSV in lockstep when undoing, redoing, or resetting a Facility SKU pick', async () => {
    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) capturedBlobs.push(obj);
      return 'blob:dc-bom-csv';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const floorPdu = device({
      id: 'dc-pdu-floor',
      name: 'DC Floor PDU',
      category: 'dc-pdu',
      weightKg: 0,
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const pduSku: ItemVariant = {
      id: 'acme-pdu-500',
      name: 'Acme PDU-500',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'Acme',
      model: 'PDU-500',
      properties: {},
      specs: { typicalW: 8000, maxW: 12000, weightKg: 950 },
    };
    const layoutInit = withColo(newLayout('dc-layout', 'New DC layout'), {
      facilities: [{ ...newFacility('facility-1', 'pdu', 500, 500, 'PDU 1'), deviceId: floorPdu.id }],
    });

    const { doc, container, getState } = await mountLayoutModule({
      project: project({ devices: [floorPdu], variants: [pduSku], layouts: [layoutInit] }),
      tab: 'layout',
      selected: { layout: layoutInit.id },
    });

    clickColoInSidebar(container, 'C01');

    const readStats = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const stat of container.queryAll((el) => el.classList.contains('stat'))) {
        const label = stat.queryAll((el) => el.classList.contains('stat-label'))[0]?.textContent.trim();
        const val = stat.queryAll((el) => el.classList.contains('stat-value'))[0]?.textContent.trim();
        if (label && val !== undefined) out[label] = val;
      }
      return out;
    };

    const findPduBomRow = (): FakeElement => {
      const row = container.queryAll(
        (el) => el.tagName === 'TR' && el.textContent.includes('DC Floor PDU') && el.querySelector('select') !== null,
      )[0];
      expect(row, 'Expected DC Floor PDU row in DC BOM').toBeDefined();
      return row!;
    };

    const readPduTotalW = (): string => {
      const cells = findPduBomRow().queryAll((el) => el.tagName === 'TD');
      const table = container.queryAll((el) => el.classList.contains('bom-tree'))[0]!;
      const headers = table.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent.trim());
      const totalWIdx = headers.indexOf('Total W');
      expect(totalWIdx).toBeGreaterThan(0);
      return cells[totalWIdx]!.textContent.trim();
    };

    const pickBomOption = (optionText: string) => {
      const sel = findPduBomRow().querySelector('select')!;
      const opt = sel.options.find((o) => o.textContent.trim() === optionText);
      expect(opt, `Expected option "${optionText}"`).toBeDefined();
      setSelectValue(sel, opt!.value);
    };

    const exportCsvText = async (): Promise<string> => {
      capturedBlobs.length = 0;
      clickButton(container, 'Export CSV');
      expect(capturedBlobs).toHaveLength(1);
      return capturedBlobs[0]!.text();
    };

    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '0 W', 'Max power': '0 W', Weight: '0.0 kg' });
    expect(readPduTotalW()).toBe('');

    pickBomOption('Acme PDU-500');
    expect(getState().project.layouts[0]!.bomItems).toEqual({ [floorPdu.id]: pduSku.id });
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '8.00 kW', 'Max power': '12.00 kW', Weight: '950.0 kg' });
    expect(readPduTotalW()).toBe('8.00 kW');
    expect(
      buildDcBomGroups(new Library(BUILTIN_CATALOG, getState().project), () => undefined, getState().project.layouts[0]!)
        .dc.facilities[0]?.unitW,
    ).toBe(8000);

    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(findPduBomRow().querySelector('select')!.value).toBe(`${floorPdu.id}--generic`);
    expect(readPduTotalW()).toBe('');
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '0 W', 'Max power': '0 W', Weight: '0.0 kg' });
    expect(await exportCsvText()).toContain('3,DC Floor PDU,PDU (room-level),Generic DC Floor PDU,1,,0,0,dc-floor PDU 1');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true, bubbles: true });
    });
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '8.00 kW', 'Max power': '12.00 kW', Weight: '950.0 kg' });
    expect(readPduTotalW()).toBe('8.00 kW');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true, bubbles: true });
    });
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '0 W', 'Max power': '0 W', Weight: '0.0 kg' });
    expect(readPduTotalW()).toBe('');

    pickBomOption('Acme PDU-500');
    expect(readStats()['Typical power']).toBe('8.00 kW');
    pickBomOption('Generic');
    expect(getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '0 W', 'Max power': '0 W', Weight: '0.0 kg' });

    clickTopDcInSidebar(container, 'New DC layout');
    pickBomOption('Acme PDU-500');
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '8.00 kW', 'Max power': '12.00 kW', Weight: '950.0 kg' });
    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true, bubbles: true });
    });
    expect(getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(readStats()).toEqual({ Racks: '0', 'Typical power': '0 W', 'Max power': '0 W', Weight: '0.0 kg' });
  });

  it('renders DC and colo sidebar tree and preserves Cabling and Tracing A/B picks while switching colos', async () => {
    const { frame, sw, srv, swRack } = makeOpticalRackFixture();
    const layout: DcLayout = {
      ...newLayout('dc-campus', 'Campus West'),
      colos: [
        { ...newColo('colo-1', 'C01', 0, 0), rows: [{ ...newRow('r1', 'R01'), tileCount: 6 }], sequence: ['r1'] },
        { ...newColo('colo-2', 'C02', 25_000, 0), rows: [{ ...newRow('r2', 'R01'), tileCount: 6 }], sequence: ['r2'] },
      ],
      assignments: [
        { id: 'rk-c1', rowId: 'r1', startTile: 0, designId: swRack.id, label: 'C01-R01-01' },
        { id: 'rk-c2', rowId: 'r2', startTile: 0, designId: swRack.id, label: 'C02-R01-01' },
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, getState } = await mountLayoutModule({
      project: project({ name: 'Multi-Colo UI Project', devices: [sw, srv], racks: [frame], rackDesigns: [swRack], layouts: [layout] }),
      tab: 'layout',
      selected: { layout: layout.id },
    });

    const subItems = container.queryAll((el) => el.classList.contains('sidebar-subitem'));
    expect(subItems.map((el) => el.textContent)).toEqual(['C011 racks', 'C021 racks']);
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    clickColoInSidebar(container, 'C01');
    expect(container.textContent).toContain('Campus West › C01');

    clickButton(container, 'Cabling');
    clickRackOnCanvas(container, 'C01-R01-01');
    clickButton(container, 'Set A = C01-R01-01');
    const sideAPort1 = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === '1',
    )[0]!;
    act(() => {
      sideAPort1.dispatch('pointerdown', { button: 0, clientX: 5, clientY: 5 });
    });

    clickColoInSidebar(container, 'C02');
    expect(container.textContent).toContain('Campus West › C02');
    expect(container.textContent).toContain('C01-R01-01 · Net Rack');

    clickRackOnCanvas(container, 'C02-R01-01');
    clickButton(container, 'Set B = C02-R01-01');
    const sideBPorts = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === '1',
    );
    expect(sideBPorts).toHaveLength(2);
    act(() => {
      sideBPorts[1]!.dispatch('pointerdown', { button: 0, clientX: 5, clientY: 5 });
    });

    clickButton(container, 'Assign 1 cable');
    expect(getState().project.layouts[0]!.crossCables).toHaveLength(1);

    clickButton(container, 'Tracing');
    clickRackOnCanvas(container, 'C02-R01-01');
    clickButton(container, 'Set A = C02-R01-01');
    clickColoInSidebar(container, 'C01');
    expect(container.textContent).toContain('C02-R01-01 · Net Rack');
    clickRackOnCanvas(container, 'C01-R01-01');
    clickButton(container, 'Set B = C01-R01-01');
    clickButton(container, '⌖ Trace');

    expect(useTraces.getState().traces).toHaveLength(1);
    expect(container.textContent).toContain('C02-R01-01 → C01-R01-01');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('renders 3-colo DC overview stats, badges, obstacle-free polylines, drag/inspector moves, add/duplicate/delete + undo, and double-click open', async () => {
    const { frame, sw, srv, lib, swRack, designs } = makeOpticalRackFixture();

    const c1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 20,
      rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
      sequence: ['r1'],
    };
    const c2: Colo = {
      ...newColo('colo-2', 'C02', 23_000, 0),
      powerBudgetKw: 10,
      rows: [{ ...newRow('r2', 'R01'), tileCount: 10 }],
      sequence: ['r2'],
    };
    const c3: Colo = {
      ...newColo('colo-3', 'C03', 46_000, 0),
      powerBudgetKw: 25,
      rows: [
        { ...newRow('r3a', 'R01'), tileCount: 8 },
        { ...newRow('r3b', 'R02'), tileCount: 8 },
      ],
      sequence: ['r3a', 'r3b'],
    };

    let dc: DcLayout = { ...newLayout('dc-three', 'Metro Campus'), colos: [c1, c2, c3] };
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r1', tile: 0 }], swRack.id).layout;
    dc = assignTiles(
      lib,
      designs,
      dc,
      [
        { rowId: 'r2', tile: 0 },
        { rowId: 'r2', tile: 2 },
      ],
      swRack.id,
    ).layout;
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r3a', tile: 0 }], swRack.id).layout;

    const rC1 = dc.assignments.find((a) => a.rowId === 'r1')!;
    const [rC2a, rC2b] = dc.assignments.filter((a) => a.rowId === 'r2');
    const rC3 = dc.assignments.find((a) => a.rowId === 'r3a')!;

    const plan12 = planCrossCables(
      lib,
      designs,
      dc,
      [
        { assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/1' },
        { assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/2' },
      ],
      [
        { assignmentId: rC2a!.id, placementId: 'sw1', portRef: 'osfp/1' },
        { assignmentId: rC2a!.id, placementId: 'sw1', portRef: 'osfp/2' },
      ],
      'aoc-800g',
    );
    const plan23 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: rC2b!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: rC3.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    const plan13 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: rC3.id, placementId: 'sw1', portRef: 'osfp/2' }],
      'aoc-800g',
    );
    dc = {
      ...dc,
      crossCables: [
        ...plan12.cables.map((c, i) => ({ id: `xc-12-${i + 1}`, ...c })),
        { id: 'xc-23', ...plan23.cables[0]! },
        { id: 'xc-13', ...plan13.cables[0]! },
      ],
    };

    const initialPairs = coloPairTraces(lib, designs, dc);
    expect(initialPairs.map((p) => [p.key, p.cables])).toEqual([
      ['colo-1|colo-2', 2],
      ['colo-2|colo-3', 1],
      ['colo-1|colo-3', 1],
    ]);
    expect(initialPairs.find((p) => p.key === 'colo-1|colo-3')!.points.some((pt) => pt.y < 0)).toBe(true);
    const initialLen12 = estimateRackPairLengthM(lib, designs, dc, rC1.id, rC2a!.id)!;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doc, container, getState } = await mountLayoutModule({
      project: project({ name: 'Three-Colo Project', devices: [sw, srv], racks: [frame], rackDesigns: [swRack], layouts: [dc] }),
      tab: 'layout',
      selected: { layout: dc.id },
    });

    const dcSvg = container.querySelector('[data-dc-plan]')!;
    const c1Group = container.querySelector('[data-colo-id="colo-1"]')!;
    const c2Group = container.querySelector('[data-colo-id="colo-2"]')!;
    const c3Group = container.querySelector('[data-colo-id="colo-3"]')!;
    expect(c1Group.getAttribute('data-colo-alert')).toBeNull();
    expect(c2Group.getAttribute('data-colo-alert')).toBe('true');
    expect(c3Group.getAttribute('data-colo-alert')).toBeNull();
    expect(c1Group.textContent).toContain('1 rack · 1/10 tiles');
    expect(c2Group.textContent).toContain('⚠ C02');
    expect(c2Group.textContent).toContain('2 racks · 2/10 tiles');
    expect(c3Group.textContent).toContain('1 rack · 1/16 tiles');

    expect(container.querySelector('[data-colo-cable-badge="colo-1|colo-2"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-colo-cable-badge="colo-1|colo-3"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-colo-cable-badge="colo-2|colo-3"]')?.textContent).toBe('1');

    const renderedPolylines = container
      .querySelector('[data-dc-cables]')!
      .queryAll((el) => el.tagName === 'polyline' && el.getAttribute('data-export') !== 'skip')
      .map((el) => el.getAttribute('points') ?? '');
    expect(renderedPolylines.length).toBeGreaterThanOrEqual(initialPairs.length);
    const expected13Attr = initialPairs.find((p) => p.key === 'colo-1|colo-3')!.points.map((p) => `${p.x},${p.y}`).join(' ');
    expect(renderedPolylines).toContain(expected13Attr);

    const perColoTable = container.querySelector('[data-per-colo-table]')!;
    expect(perColoTable.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent)).toEqual([
      'Colo',
      'Racks',
      'IT kW',
      'Budget kW',
      'Spare kW',
      'Tiles',
      'Empty rows',
    ]);
    const rows = perColoTable
      .queryAll((el) => el.tagName === 'TR')
      .slice(1)
      .map((tr) => ({
        cls: tr.className,
        cells: tr.queryAll((td) => td.tagName === 'TD').map((td) => td.textContent),
      }));
    expect(rows[0]!.cls).toBe('');
    expect(rows[0]!.cells[0]).toBe('C01');
    expect(rows[0]!.cells[5]).toBe('1 / 10');
    expect(rows[1]!.cls).toContain('warn');
    expect(rows[1]!.cells[0]).toBe('C02');
    expect(Number(rows[1]!.cells[4])).toBeLessThan(0);
    expect(rows[2]!.cells[6]).toBe('1');
    expect(computeDcMetrics(lib, designs, dc).warnings.some((w) => w.includes('exceeds 10 kW budget'))).toBe(true);
    expect(container.textContent).toContain('exceeds 10 kW budget');

    act(() => {
      c2Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      dcSvg.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
    });
    const yInput = findInspectorInput(container, 'Y mm');
    expect(yInput.value).toBe('0');
    act(() => {
      yInput.focus();
    });
    setInputValue(yInput, '10000');
    act(() => {
      yInput.dispatch('change');
      yInput.blur();
    });

    const afterMove = getState().project.layouts[0]!;
    expect(afterMove.colos.find((c) => c.id === 'colo-2')?.y).toBe(10_000);
    const movedLen12 = estimateRackPairLengthM(lib, designs, afterMove, rC1.id, rC2a!.id)!;
    expect(movedLen12).toBe(initialLen12 + 10);
    expect(buildDcBomGroups(lib, designs, afterMove).dc.crossRack.some((l) => l.item.endsWith(` ${movedLen12} m`) && l.qty === 2)).toBe(true);

    const prevX = afterMove.colos.find((c) => c.id === 'colo-2')!.x;
    act(() => {
      c2Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      dcSvg.dispatch('pointermove', { buttons: 1, clientX: 60, clientY: 0 });
      dcSvg.dispatch('pointerup', { button: 0, clientX: 60, clientY: 0 });
    });
    const draggedX = getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!.x;
    expect(draggedX).toBeGreaterThan(prevX);
    expect(draggedX % 100).toBe(0);
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!.x).toBe(prevX);

    const worldEl = dcSvg.querySelector('[data-dc-world]')!;
    const ctmSpy = vi.spyOn(worldEl, 'getScreenCTM').mockReturnValue(null);
    act(() => {
      c2Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      dcSvg.dispatch('pointermove', { buttons: 1, clientX: 40, clientY: 0 });
      dcSvg.dispatch('pointerup', { button: 0, clientX: 40, clientY: 0 });
    });
    ctmSpy.mockRestore();
    expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!.x).toBeGreaterThan(prevX);
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!.x).toBe(prevX);

    clickButton(container, '+ Colo');
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);
    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

    act(() => {
      container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      container.querySelector('[data-dc-plan]')!.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
    });
    clickButton(container, 'Duplicate');
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(5);

    clickButton(container, 'Delete');
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(4);

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(5);

    act(() => {
      container.querySelector('[data-colo-id="colo-3"]')!.dispatch('dblclick', { button: 0 });
    });
    expect(container.querySelector('[data-dc-plan]')).toBeNull();
    expect(container.textContent).toContain('Metro Campus › C03');

    clickTopDcInSidebar(container, 'Metro Campus');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

    const southBlockedLayout: DcLayout = {
      ...dc,
      colos: [
        ...dc.colos.map((c) => ({ ...c, y: 19_000 })),
        newColo('colo-n1', 'N01', 0, 0),
        newColo('colo-n2', 'N02', 23_000, 0),
        newColo('colo-n3', 'N03', 46_000, 0),
      ],
    };
    act(() => {
      getState().update('layouts', dc.id, () => southBlockedLayout);
    });
    const southTrace13 = coloPairTraces(lib, designs, southBlockedLayout).find((p) => p.key === 'colo-1|colo-3')!;
    expect(southTrace13.points.some((pt) => pt.y > 19_000 + 16_000)).toBe(true);
    const southPolylines = container
      .querySelector('[data-dc-cables]')!
      .queryAll((el) => el.tagName === 'polyline' && el.getAttribute('data-export') !== 'skip')
      .map((el) => el.getAttribute('points') ?? '');
    expect(southPolylines).toContain(southTrace13.points.map((p) => `${p.x},${p.y}`).join(' '));
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('keeps toolbar, mode switcher, + Colo, and Ctrl+Z/Ctrl+Y active on a 0-colo layout across Cabling and Tracing', async () => {
    const dc = newLayout('dc-layout', 'New DC layout');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doc, container, getState } = await mountLayoutModule({
      project: project({ name: 'Zero-Colo Project', layouts: [dc] }),
      tab: 'layout',
      selected: { layout: dc.id },
    });

    const c1Group = container.querySelector('[data-colo-id="colo-1"]')!;
    const dcSvg = container.querySelector('[data-dc-plan]')!;
    act(() => {
      c1Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      dcSvg.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
    });
    const inspectorDelete = container
      .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Delete')
      .at(-1)!;
    click(inspectorDelete);

    expect(getState().project.layouts[0]!.colos).toHaveLength(0);
    expect(container.textContent).toContain('No colos yet — click + Colo to add one.');
    expect(findButtonByText(container, '+ Colo')).toBeDefined();
    expect(findButtonByText(container, 'Undo')?.disabled).toBe(false);

    clickButton(container, 'Cabling');
    expect(container.textContent).not.toContain('Select or create a DC layout.');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(container.textContent).toContain('Cross-rack cabling');
    expect(findButtonByText(container, '+ Colo')?.disabled).toBe(false);
    expect(findButtonByText(container, 'Undo')?.disabled).toBe(false);

    clickButton(container, 'Tracing');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(container.textContent).toContain('Topo tracing');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01']);
    expect(container.querySelector('[data-dc-plan]')).toBeNull();

    clickButton(container, 'Layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(container.querySelector('[data-colo-id="colo-1"]')).not.toBeNull();

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos).toHaveLength(0);
    clickButton(container, 'Cabling');
    clickButton(container, '+ Colo');
    expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01']);
    expect(container.querySelector('[data-dc-plan]')).toBeNull();

    act(() => {
      getState().select('layout', undefined);
    });
    expect(container.textContent).toContain('Select or create a DC layout.');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('opens the selected colo on overview-to-Cabling/Tracing switch and returns cleanly via the sidebar without dual-active rows', async () => {
    const { frame, sw, srv, lib, swRack, designs } = makeOpticalRackFixture();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, getState } = await mountLayoutModule({
      project: project({ name: 'Mode Switch Project', devices: [sw, srv], racks: [frame], rackDesigns: [swRack], layouts: [] }),
      tab: 'layout',
    });

    clickButton(container, '+ New');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(getActiveSidebarLabels(container)).toEqual(['dc:New DC layout']);

    clickButton(container, '+ Colo');
    expect(findInspectorInput(container, 'Colo name').value).toBe('C02');
    expect(getActiveSidebarLabels(container)).toEqual(['dc:New DC layout']);

    clickButton(container, 'Cabling');
    expect(container.querySelector('[data-dc-plan]')).toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout › C02');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C02']);

    clickTopDcInSidebar(container, 'New DC layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(findInspectorInput(container, 'Colo name').value).toBe('C02');
    expect(getActiveSidebarLabels(container)).toEqual(['dc:New DC layout']);

    let wiredDc: DcLayout = {
      ...newLayout('dc-layout', 'New DC layout'),
      colos: [
        { ...newColo('colo-1', 'C01', 0, 0), rows: [{ ...newRow('r1', 'R01'), tileCount: 6 }], sequence: ['r1'] },
        { ...newColo('colo-2', 'C02', 20_000 + COLO_GAP_MM, 0), rows: [{ ...newRow('r2', 'R01'), tileCount: 6 }], sequence: ['r2'] },
        { ...newColo('colo-3', 'C03', 2 * (20_000 + COLO_GAP_MM), 0), rows: [{ ...newRow('r3', 'R01'), tileCount: 6 }], sequence: ['r3'] },
      ],
    };
    wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r1', tile: 0 }], swRack.id).layout;
    wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r2', tile: 0 }], swRack.id).layout;
    wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r3', tile: 0 }], swRack.id).layout;
    const rkC2 = wiredDc.assignments.find((a) => a.rowId === 'r2')!;
    const rkC3 = wiredDc.assignments.find((a) => a.rowId === 'r3')!;
    const planned = planCrossCables(
      lib,
      designs,
      wiredDc,
      [{ assignmentId: rkC2.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: rkC3.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    wiredDc = { ...wiredDc, crossCables: [{ id: 'xc-23', ...planned.cables[0]! }] };

    act(() => {
      getState().update('layouts', 'dc-layout', () => wiredDc);
    });

    act(() => {
      container.querySelector('[data-colo-id="colo-3"]')!.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
      container.querySelector('[data-dc-plan]')!.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
    });
    expect(findInspectorInput(container, 'Colo name').value).toBe('C03');

    clickButton(container, 'Tracing');
    expect(getCanvasTitle(container)).toBe('New DC layout › C03');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C03']);

    clickRackOnCanvas(container, 'C03-R01-01');
    clickButton(container, 'Set A = C03-R01-01');
    clickButton(container, '⌖ Trace');
    expect(getCanvasTitle(container)).toBe('New DC layout — C03-R01-01 → all');

    clickTopDcInSidebar(container, 'New DC layout');
    expect(useTraces.getState().openId).toBeUndefined();
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(getActiveSidebarLabels(container)).toEqual(['dc:New DC layout']);

    clickColoInSidebar(container, 'C01');
    expect(getCanvasTitle(container)).toBe('New DC layout › C01');
    clickButton(container, 'Cabling');
    expect(getCanvasTitle(container)).toBe('New DC layout › C01');

    clickRackOnCanvas(container, 'C01-R01-01');
    clickButton(container, 'Set A = C01-R01-01');
    expect(container.textContent).toContain('C01-R01-01 · Net Rack');

    clickTopDcInSidebar(container, 'New DC layout');
    const c2SummaryRow = container
      .querySelector('[data-per-colo-table]')!
      .queryAll((el) => el.tagName === 'TR')
      .find((tr) => tr.textContent.startsWith('C02'))!;
    click(c2SummaryRow);
    expect(findInspectorInput(container, 'Colo name').value).toBe('C02');

    clickButton(container, 'Cabling');
    expect(container.querySelector('[data-dc-plan]')).toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout › C02');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C02']);
    expect(container.textContent).toContain('C01-R01-01 · Net Rack');
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe('LayoutModule multi-selection plain-click narrowing vs drag preservation', () => {
  it('narrows DC overview colo multi-selection on plain click while preserving multi-colo drag and pointercancel', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      { project: project(), tab: 'layout' },
    );
    const { doc, container } = view;

    const findToolbarBtn = (label: string): FakeElement | undefined =>
      container
        .querySelector('.canvas-toolbar')
        ?.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
      )[0];
      return lbl?.querySelector('input') ?? undefined;
    };

    const getColoHitRect = (coloId: string): FakeElement => {
      const group = container.querySelector(`[data-colo-id="${coloId}"]`);
      expect(group, `Expected [data-colo-id="${coloId}"]`).not.toBeNull();
      return group!.querySelector('rect')!;
    };

    try {
      clickButton(container.querySelector('.sidebar')!, '+ New');
      click(findToolbarBtn('+ Colo')!);
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { shiftKey: true });
      });

      expect(container.textContent).toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')).toBeUndefined();

      const beforeDrag = view.getState().project.layouts[0]!.colos.map((c) => ({ id: c.id, x: c.x }));
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 100,
          fromY: 100,
          moves: [{ x: 180, y: 100 }],
        });
      });
      const afterDrag = view.getState().project.layouts[0]!.colos;
      const dx1 = afterDrag.find((c) => c.id === 'colo-1')!.x - beforeDrag.find((c) => c.id === 'colo-1')!.x;
      const dx2 = afterDrag.find((c) => c.id === 'colo-2')!.x - beforeDrag.find((c) => c.id === 'colo-2')!.x;
      expect(dx1).toBeGreaterThan(0);
      expect(dx2).toBe(dx1);
      expect(container.textContent).toContain('2 colos — changes apply to all');

      act(() => {
        const hit = getColoHitRect('colo-1');
        hit.dispatch('pointerdown', { pointerId: 9, button: 0, buttons: 1, clientX: 180, clientY: 100 });
        const captured = doc.pointerCaptures.get(9) ?? hit;
        captured.dispatch('pointercancel', { pointerId: 9, clientX: 180, clientY: 100 });
      });
      expect(container.textContent).toContain('2 colos — changes apply to all');

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 180,
          fromY: 100,
          moves: [{ x: 182, y: 102 }],
        });
      });
      expect(container.textContent).not.toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')?.value).toBe('C01');
      expect(findInspectorInput('X mm')).toBeDefined();
      expect(findInspectorInput('Room width mm')).toBeDefined();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open floor plan'),
      ).toHaveLength(1);
      expect(findToolbarBtn('Duplicate')?.textContent.trim()).toBe('Duplicate');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      errSpy.mockRestore();
    }
  });

  it('narrows floor-plan multi-selections of racks (normal & low zoom), rows, aisles, trays, facilities, and doors on plain click while preserving multi-rack drag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const frame = rackFrame({ id: 'srv-48', kind: 'server', units: 48, widthMm: 600 });
    const design = rackDesign({ id: 'new-rack-design', name: 'New rack design', abbr: 'NRD', templateId: frame.id });
    const view = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: project({ racks: [frame], rackDesigns: [design] }),
        tab: 'layout',
      },
    );
    const { doc, container } = view;

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const matches = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').trim() === labelText,
      );
      return matches.at(-1)?.querySelector('input') ?? undefined;
    };

    const clickAddMenuItem = (itemLabel: string) => {
      const toolbar = container.querySelector('.canvas-toolbar')!;
      click(toolbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!);
      click(toolbar.queryAll((el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === itemLabel)[0]!);
    };

    const clickGroupSelectBtn = (prefix: string) => {
      clickButton(container, (el) => el.textContent.trim().startsWith(prefix), prefix);
    };

    const getCanvasSvg = (): FakeElement => {
      const svg = container.querySelector('.drawing');
      expect(svg, 'Expected floor-plan <svg class="drawing">').not.toBeNull();
      return svg!;
    };

    try {
      clickButton(container.querySelector('.sidebar')!, '+ New');
      click(container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!);
      expect(container.querySelector('[data-dc-plan]')).toBeNull();

      click(container.querySelector('.zoom-level')!);
      expect(container.querySelector('.zoom-level')?.textContent).toBe('100%');

      clickAddMenuItem('Row');
      clickAddMenuItem('Row');
      const row1Id = view.getState().project.layouts[0]!.colos[0]!.rows[0]!.id;

      const svg = getCanvasSvg();
      const rowHitRect = container.querySelector(`[data-row-hit="${row1Id}"]`)!;
      const ptTile0 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300, 0, 20000, 16000);
      const ptTile1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2900, 0, 20000, 16000);

      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile0.clientX, fromY: ptTile0.clientY });
      });
      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile1.clientX, fromY: ptTile1.clientY, shiftKey: true });
      });

      const paletteRow = container.queryAll(
        (el) => el.textContent.includes('New rack design') && el.classList.contains('palette-item'),
      )[0];
      if (paletteRow) click(paletteRow);
      clickButton(container, 'Assign 2 racks');

      expect(container.textContent).toContain('2 racks selected');
      expect(findInspectorInput('Rack label')).toBeUndefined();

      const [rack1Id, rack2Id] = view.getState().project.layouts[0]!.assignments.map((a) => a.id);
      const getRackHitRect = (id: string): FakeElement =>
        container.querySelector(`[data-rack-assignment="${id}"]`)!.querySelector('rect')!;

      const dragEnd = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300 + 1200, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptTile0.clientX,
          fromY: ptTile0.clientY,
          moves: [{ x: dragEnd.clientX, y: dragEnd.clientY }],
        });
      });
      expect(view.getState().project.layouts[0]!.assignments.map((a) => a.startTile)).toEqual([2, 3]);
      expect(container.textContent).toContain('2 racks selected');

      const ptMovedRack1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2000 + 2 * 600 + 300, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptMovedRack1.clientX,
          fromY: ptMovedRack1.clientY,
          moves: [{ x: ptMovedRack1.clientX + 2, y: ptMovedRack1.clientY + 2 }],
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-03');

      const zoomOutBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '−')[0]!;
      while (!zoomOutBtn.disabled) {
        click(zoomOutBtn);
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), { shiftKey: false, fromX: 120, fromY: 120 });
      });
      const ptRack2LowZoom = planPointToClient(svg as unknown as SVGSVGElement, 3600, 4100, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(container.querySelector(`[data-row-hit="${row1Id}"]`)!, {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
          shiftKey: true,
        });
      });
      expect(container.textContent).toContain('2 racks selected');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack2Id!), {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-04');

      click(container.querySelector('.zoom-level')!);

      clickGroupSelectBtn('All rows (2)');
      expect(container.textContent).toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')).toBeUndefined();

      const row1HeaderRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent === 'Row 1')[0]!
        .closest('g')!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(row1HeaderRect, { fromX: 150, fromY: 80 });
      });
      expect(container.textContent).not.toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')?.value).toBe('Row 1');

      clickAddMenuItem('Aisle');
      clickAddMenuItem('Aisle');
      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');

      const firstAisleRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('cold aisle'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(firstAisleRect, { fromX: 200, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');
      expect(container.textContent).not.toContain('2 aisles — changes apply to all');

      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');
      const secondResizeHandle = getCanvasSvg().queryAll((el) => el.classList.contains('resize-handle'))[1]!;
      act(() => {
        doc.browserPointerClickSequence(secondResizeHandle, { fromX: 240, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');

      clickAddMenuItem('Tray');
      clickAddMenuItem('Floating tray');
      clickGroupSelectBtn('All trays (2)');
      expect(container.textContent).toContain('2 trays — changes apply to all');

      const trayText = getCanvasSvg().queryAll(
        (el) => el.tagName === 'text' && el.textContent.includes('tray (overhead)'),
      )[0]!;
      act(() => {
        doc.browserPointerClickSequence(trayText, { fromX: 210, fromY: 260 });
      });
      expect(container.textContent).toContain('1 tray');
      expect(container.textContent).not.toContain('2 trays — changes apply to all');

      clickAddMenuItem('PDU');
      clickAddMenuItem('Cooling');
      clickGroupSelectBtn('Facilities (2)');
      expect(container.textContent).toContain('2 facilities — changes apply to all');
      expect(findInspectorInput('Name')?.value).not.toBe('PDU 1');

      const pdu1Rect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('PDU 1'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(pdu1Rect, { fromX: 80, fromY: 80 });
      });
      expect(container.textContent).toContain('1 facility');
      expect(findInspectorInput('Name')?.value).toBe('PDU 1');

      clickAddMenuItem('Door');
      clickAddMenuItem('Door');
      clickGroupSelectBtn('Doors (2)');
      expect(container.textContent).toContain('2 doors — changes apply to all');

      const entryLine = getCanvasSvg()
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('Entry —'))[0]!
        .parentElement!.querySelector('line')!;

      act(() => {
        entryLine.dispatch('pointerdown', { pointerId: 11, button: 0, buttons: 1, clientX: 300, clientY: 500 });
        const captured = doc.pointerCaptures.get(11) ?? getCanvasSvg();
        captured.dispatch('pointercancel', { pointerId: 11, clientX: 300, clientY: 500 });
      });
      expect(container.textContent).toContain('2 doors — changes apply to all');

      act(() => {
        doc.browserPointerClickSequence(entryLine, { fromX: 300, fromY: 500 });
      });
      expect(container.textContent).toContain('1 door');
      expect(findInspectorInput('Name')?.value).toBe('Entry');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      errSpy.mockRestore();
    }
  });
});

function extractDeviceFaceSummary(sideEl: FakeElement) {
  const out: Record<string, { face: string; groups: { label: string; cells: string[] }[] }[]> = {};
  for (const devEl of sideEl.queryAll((el) => el.classList.contains('cross-device'))) {
    const rawName = devEl.queryAll((el) => el.classList.contains('cross-device-name'))[0]?.textContent.trim() ?? '';
    const devLabel = rawName.replace(/^[☐☑]\s*/, '');
    const faces = devEl.queryAll((el) => el.classList.contains('cross-face')).map((faceEl) => {
      const faceName = faceEl.queryAll((el) => el.classList.contains('cross-face-name'))[0]?.textContent.trim() ?? '';
      const groups = faceEl.queryAll((el) => el.classList.contains('cross-group')).map((grpEl) => {
        const grpLabel =
          grpEl.childNodes.find((n): n is FakeElement => n instanceof FakeElement && n.classList.contains('muted'))?.textContent.trim() ?? '';
        const cells = grpEl
          .queryAll((el) => el.classList.contains('cross-cell'))
          .map((cell) => ({
            col: Number(cell.style.gridColumn ?? 1),
            row: Number(cell.style.gridRow ?? 1),
            text: cell.queryAll((el) => el.classList.contains('cross-port')).map((p) => p.textContent.trim()).join('/'),
          }))
          .sort((a, b) => a.row - b.row || a.col - b.col)
          .map((c) => c.text);
        return { label: grpLabel, cells };
      });
      return { face: faceName, groups };
    });
    out[devLabel] = faces;
  }
  return out;
}

function extractTextNodes(svgXml: string): string[] {
  const out: string[] = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svgXml)) !== null) {
    out.push(
      m[1]!
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>'),
    );
  }
  return out;
}

function countRackGroups(svgXml: string): number {
  return (svgXml.match(/\bdata-rack-assignment="/g) ?? []).length;
}

describe('LayoutModule cross-rack cabling and tracing across physical rack faces', () => {
  it('wires cross-rack trunks, traces pass-through paths, and reacts live when rack template or placement faces flip', async () => {
    const passPanel = device({
      id: 'vendora-4p-fh',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'mpo',
          label: 'MPO',
          formFactor: 'MPO-12',
          count: 4,
          speedGbps: 0,
          lanes: 12,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const sidepodPanel = device({ ...passPanel, id: 'vendora-spp', category: 'sidepod-patch-panel' });
    const swOsfp = device({
      id: 'sw-osfp',
      ports: [
        portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 }),
        portGroup({ id: 'mgmt', label: 'MGMT', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
    });
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const splitRack = rackFrame({
      ...structuredClone(base),
      id: 'split-face-sidepods',
      sideElements: base.sideElements.map((el) => {
        if (el.id === 'sidepod-l') return { ...el, faces: 'front' };
        if (el.id === 'sidepod-r') return { ...el, faces: 'rear' };
        return el;
      }),
    });
    const lib = library({ devices: [passPanel, sidepodPanel, swOsfp], racks: [splitRack] });

    let sfr: RackDesign = rackDesign({
      id: 'sfr-e2e',
      templateId: splitRack.id,
      abbr: 'SFR',
      placements: [
        newPlacement('spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pp1', passPanel.id, 'PP1', { kind: 'rack', position: 48, face: 'rear' }),
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 42, face: 'rear' }), groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } } },
      ],
    });
    for (const [swPort, targetId] of [['osfp/1', 'pp1'], ['osfp/2', 'spp1'], ['osfp/3', 'spp2']] as const) {
      const plan = planCable(lib, sfr, [{ placementId: 'sw1', portRef: swPort, connector: 1 }], [{ placementId: targetId, portRef: 'mpo/1', connector: 1 }], 'mpo12-smf', 'auto');
      expect(plan.error).toBeUndefined();
      sfr = { ...sfr, cables: [...sfr.cables, ...plan.runs.map((r, i) => ({ ...r, id: `c-${targetId}-${i}` }))] };
    }
    sfr = {
      ...sfr,
      crossRack: toggleCrossRack(
        sfr,
        [
          { placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo-r/1', connector: 1 },
        ],
        lib,
      ).crossRack,
    };
    expect(designIssues(lib, sfr).count).toBe(0);

    const r1 = addRowAfter(newLayout('dc-sfr-e2e', 'Split-Face Pod'));
    const a1 = addAisleAfter(r1.layout, r1.id!);
    const t1 = addTrayOver(a1.layout, a1.id!);
    const dcLayout = assignTiles(
      lib,
      (id) => (id === sfr.id ? sfr : undefined),
      t1.layout,
      [{ rowId: r1.id!, tile: 0 }, { rowId: r1.id!, tile: 2 }],
      sfr.id,
    ).layout;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: project({ devices: [passPanel, sidepodPanel, swOsfp], racks: [splitRack], rackDesigns: [sfr], layouts: [dcLayout] }),
        tab: 'layout',
        selected: { layout: dcLayout.id },
      },
    );

    try {
      act(() => {
        view.container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!.click();
      });
      act(() => {
        view.container.querySelector('.zoom-level')!.click();
      });

      const selectRackOnCanvas = (assignmentId: string) => {
        const group = view.container.querySelector(`[data-rack-assignment="${assignmentId}"]`)!;
        act(() => {
          view.doc.browserPointerClickSequence(group.querySelector('rect')!);
        });
      };

      const colo = dcLayout.colos[0]!;
      const row = colo.rows[0]!;
      const [rackA, rackB] = dcLayout.assignments;
      const labelA = displayRackLabel(rackA!, row, colo);
      const labelB = displayRackLabel(rackB!, row, colo);

      clickButton(view.container, 'Cabling');
      selectRackOnCanvas(rackA!.id);
      clickButton(view.container, `Set A = ${labelA}`);
      selectRackOnCanvas(rackB!.id);
      clickButton(view.container, `Set B = ${labelB}`);

      const sideCols = () => view.container.queryAll((el) => el.classList.contains('cross-side'));
      expect(sideCols()).toHaveLength(2);
      expect(extractDeviceFaceSummary(sideCols()[0]!)).toEqual({
        PP1: [{ face: 'front', groups: [{ label: 'MPO (rear)', cells: ['4', '3', '2', '1'] }] }],
        SPP1: [{ face: 'front', groups: [{ label: 'MPO', cells: ['1', '2', '3', '4'] }, { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] }] }],
        SPP2: [{ face: 'rear', groups: [{ label: 'MPO', cells: ['1', '2', '3', '4'] }, { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] }] }],
      });

      const clickCrossPort = (sideIdx: 0 | 1, devLabel: string, face: 'front' | 'rear', groupLabel: string, portLabel: string) => {
        const devEl = sideCols()[sideIdx]!.queryAll(
          (el) => el.classList.contains('cross-device') && el.queryAll((n) => n.classList.contains('cross-device-name') && n.textContent.trim() === devLabel).length > 0,
        )[0]!;
        const faceEl = devEl.queryAll(
          (el) => el.classList.contains('cross-face') && el.queryAll((n) => n.classList.contains('cross-face-name') && n.textContent.trim() === face).length > 0,
        )[0]!;
        const grpEl = faceEl.queryAll(
          (el) => el.classList.contains('cross-group') && el.childNodes.some((n) => n instanceof FakeElement && n.classList.contains('muted') && n.textContent.trim() === groupLabel),
        )[0]!;
        const btn = grpEl.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === portLabel)[0]!;
        act(() => {
          btn.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
          view.doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
        });
      };

      for (const sideIdx of [0, 1] as const) {
        clickCrossPort(sideIdx, 'PP1', 'front', 'MPO (rear)', '1');
        clickCrossPort(sideIdx, 'SPP1', 'front', 'MPO (rear)', '1');
        clickCrossPort(sideIdx, 'SPP2', 'rear', 'MPO (rear)', '1');
      }
      clickButton(view.container, 'Assign 3 cables');
      expect(view.getState().project.layouts[0]!.crossCables).toHaveLength(3);

      clickButton(view.container, 'Tracing');
      selectRackOnCanvas(rackA!.id);
      clickButton(view.container, `Set A = ${labelA}`);
      selectRackOnCanvas(rackB!.id);
      clickButton(view.container, `Set B = ${labelB}`);

      const traceSummaryA = extractDeviceFaceSummary(sideCols()[0]!);
      expect(traceSummaryA.SW1!.map((f) => [f.face, f.groups.map((g) => g.label)])).toEqual([
        ['front', ['PSU']],
        ['rear', ['OSFP', 'MGMT']],
      ]);

      clickButton(view.container, '☐ SPP1');
      expect(sideCols()[0]!.textContent).toContain('8 picked');
      clickButton(view.container, '☑ SPP1');
      expect(sideCols()[0]!.textContent).toContain('whole rack');

      clickButton(view.container, '⌖ Trace');
      expect(view.container.textContent).toContain('15 links traced.');
      const liveTrace = useTraces.getState().traces[0]!;
      expect(liveTrace.links).toHaveLength(15);

      const liveLib = library(view.getState().project);
      const liveLayout = view.getState().project.layouts[0]!;
      const liveLookup = (id: string) => view.getState().project.rackDesigns.find((d) => d.id === id);
      expect(topoTraceMod.bypassPassThrough(liveLib, liveTrace.links, liveLookup, liveLayout)).toHaveLength(3);
      const collapsed = topoTraceMod.traceDrawing(liveLib, liveLookup, liveLayout, liveTrace, new Set(), true);
      expect(collapsed.nodes.map((n) => n.label)).toEqual(['SW1', 'SW1']);
      expect(collapsed.totalCables).toBe(3);

      act(() => {
        view.getState().upsert('racks', {
          ...splitRack,
          sideElements: splitRack.sideElements.map((el) => (el.id === 'sidepod-l' ? { ...el, faces: 'rear' } : el)),
        });
        const liveDesign = view.getState().project.rackDesigns[0]!;
        view.getState().upsert('rackDesigns', {
          ...liveDesign,
          placements: liveDesign.placements.map((p) => (p.id === 'pp1' ? { ...p, mount: { kind: 'rack', position: 48, face: 'front' } } : p)),
        });
      });
      const updatedA = extractDeviceFaceSummary(sideCols()[0]!);
      expect(updatedA.SPP1!.map((f) => f.face)).toEqual(['rear']);
      expect(updatedA.PP1!.map((f) => [f.face, f.groups.map((g) => g.label)])).toEqual([
        ['front', ['MPO']],
        ['rear', ['MPO (rear)']],
      ]);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('LayoutModule', () => {
  it('exports full 100%-zoom rack labels, row metrics, and tile grids at 35%, 33%, and 25% zoom matching 50% and 100% zoom', async () => {
    const torDev = device({
      id: 'sw-100g',
      category: 'switch',
      power: { typicalW: 300, maxW: 500 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const baseProj = project({ devices: [torDev], racks: [frame] });
    const baseLib = library(baseProj);

    let acrDesign = rackDesign({
      id: 'acme-compute-rack',
      name: 'Acme Compute Rack',
      templateId: frame.id,
      abbr: 'ACR',
      placements: [newPlacement('tor-1', torDev.id, 'TOR-1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const crossPortRef = 'qsfp28/1';
    const toggled = toggleCrossRack(acrDesign, [{ placementId: 'tor-1', portRef: crossPortRef }], baseLib);
    expect(toggled.error).toBeUndefined();
    acrDesign = { ...acrDesign, crossRack: toggled.crossRack };

    let layout = newLayout('new-dc-layout', 'New DC layout');
    const r1Added = addRowAfter(layout, undefined, 'colo-1');
    layout = r1Added.layout;
    const aisleAdded = addAisleAfter(layout, r1Added.id, false, 'colo-1');
    layout = aisleAdded.layout;
    const r2Added = addRowAfter(layout, aisleAdded.id, 'colo-1');
    layout = r2Added.layout;
    layout = addTrayOver(layout, aisleAdded.id, 'colo-1').layout;

    const designLookup = (id: string) => (id === acrDesign.id ? acrDesign : undefined);
    const assigned = assignTiles(
      baseLib,
      designLookup,
      layout,
      [
        { rowId: r1Added.id, tile: 0 },
        { rowId: r1Added.id, tile: 1 },
        { rowId: r1Added.id, tile: 2 },
      ],
      acrDesign.id,
    );
    layout = assigned.layout;

    const plan = planCrossCables(
      baseLib,
      designLookup,
      layout,
      [{ assignmentId: assigned.ids[0]!, placementId: 'tor-1', portRef: crossPortRef, connector: 1 }],
      [{ assignmentId: assigned.ids[2]!, placementId: 'tor-1', portRef: crossPortRef, connector: 1 }],
      'aoc-100g',
    );
    expect(plan.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: plan.cables.map((c, idx) => ({ ...c, id: `cc-${idx + 1}` })),
    };

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:mock-${exportedBlobs.length}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, rackDesigns: [acrDesign], layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    const c01Sub = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0]!;
    expect(c01Sub).toBeDefined();
    click(c01Sub);

    const zoomBtn = () => container.queryAll((el) => el.classList.contains('zoom-level'))[0]!;
    expect(zoomBtn().textContent).toBe('35%');

    const liveSvg = () => container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    expect(liveSvg().queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(0);

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const svgAt35 = await exportedBlobs[0]!.text();

    expect(svgAt35).toContain('width="2240"');
    expect(svgAt35).toContain('height="1840"');
    expect(svgAt35).toContain('viewBox="-1200 -1200 22400 18400"');
    expect(svgAt35).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgAt35).toContain('font-family="Inter, system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif"');
    expect(svgAt35).not.toContain('data-export="skip"');
    expect(svgAt35).not.toContain('var(--');
    expect(countRackGroups(svgAt35)).toBe(3);

    const dcMetrics = computeDcMetrics(baseLib, designLookup, layout);
    const row1Metrics = dcMetrics.rows.find((r) => r.rowId === r1Added.id)!;
    const expectedRow1Kw = `${Math.round(row1Metrics.typicalW / 100) / 10}/400kW`;

    const textsAt35 = extractTextNodes(svgAt35);
    expect(textsAt35).toContain('Row 1');
    expect(textsAt35).toContain(expectedRow1Kw);
    expect(textsAt35).toContain('3/20 tiles');
    expect(textsAt35).toContain('Row 2');
    expect(textsAt35).toContain('0/400kW');
    expect(textsAt35).toContain('0/20 tiles');
    expect(textsAt35.filter((t) => t === 'ACR')).toHaveLength(3);
    expect(textsAt35).toContain('C01-Row1-01');
    expect(textsAt35).toContain('C01-Row1-02');
    expect(textsAt35).toContain('C01-Row1-03');
    expect((svgAt35.match(/<path d="M\d+,\d+H\d+/g) ?? []).length).toBe(2);
    expect(svgAt35).toContain('data-cross-traces=""');

    const zoomOutBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom out')[0]!;
    click(zoomOutBtn);
    expect(zoomBtn().textContent).toBe('33%');
    clickButton(container, 'Export SVG');
    expect(await exportedBlobs[1]!.text()).toBe(svgAt35);

    click(zoomOutBtn);
    expect(zoomBtn().textContent).toBe('25%');
    clickButton(container, 'Export SVG');
    expect(await exportedBlobs[2]!.text()).toBe(svgAt35);

    const zoomInBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom in')[0]!;
    click(zoomInBtn);
    click(zoomInBtn);
    expect(zoomBtn().textContent).toBe('50%');
    expect(liveSvg().queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(3);

    clickButton(container, 'Export SVG');
    const svgAt50 = await exportedBlobs[3]!.text();
    expect(countRackGroups(svgAt50)).toBe(3);
    expect(extractTextNodes(svgAt50)).toEqual(textsAt35);
    expect((svgAt50.match(/<path d="M\d+,\d+H\d+/g) ?? []).length).toBe(2);
    expect(svgAt35).toBe(svgAt50);

    click(zoomBtn());
    expect(zoomBtn().textContent).toBe('100%');
    clickButton(container, 'Export SVG');
    const svgAt100 = await exportedBlobs[4]!.text();
    expect(countRackGroups(svgAt100)).toBe(3);
    expect(extractTextNodes(svgAt100)).toEqual(textsAt35);
    expect(svgAt35).toBe(svgAt100);

    clickButton(container, '⟳ 90°');
    while (zoomBtn().textContent !== '25%') {
      click(zoomOutBtn);
    }
    expect(zoomBtn().textContent).toBe('25%');

    clickButton(container, 'Cabling');
    const coloPlan = computeFloorPlan(layout.colos[0]!);
    const r1Rect = coloPlan.rects.get(r1Added.id)!;
    const tile0Pt = planPointToClient(
      liveSvg() as unknown as SVGSVGElement,
      r1Rect.x + r1Rect.widthMm / 2,
      r1Rect.y + 300,
      90,
      layout.colos[0]!.room.widthMm,
      layout.colos[0]!.room.depthMm,
    );
    const r1Hit = liveSvg().querySelector(`[data-row-hit="${r1Added.id}"]`)!;
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...tile0Pt });
      liveSvg().dispatch('pointerup', { button: 0, ...tile0Pt });
    });
    clickButton(container, 'Set A = C01-Row1-01');

    clickButton(container, 'Export SVG');
    const svgRotatedCabling = await exportedBlobs[5]!.text();
    expect(svgRotatedCabling).toContain('width="1840"');
    expect(svgRotatedCabling).toContain('height="2240"');
    expect(svgRotatedCabling).toContain('viewBox="-1200 -1200 18400 22400"');
    expect(countRackGroups(svgRotatedCabling)).toBe(3);
    const rotatedTexts = extractTextNodes(svgRotatedCabling);
    expect(rotatedTexts.filter((t) => t === 'ACR')).toHaveLength(3);
    expect(rotatedTexts).toContain('C01-Row1-01');
    expect(rotatedTexts).toContain('A');

    expect(errSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps LayoutModule interactive and skips redundant trace reconciliations on 2,624 racks (64 SUs)', async () => {
    const railProj = await loadExampleProject();
    const lib = library(railProj);
    const baseTopo = railProj.topologies[0]!;
    const scaledSource = baseTopo.source
      .replace('count: 8192', 'count: 1024')
      .replace('count: 16384', 'count: 2048')
      .replace('count: 131072', 'count: 16384')
      .replaceAll('count: 512', 'count: 64');
    const virtual64 = parseVirtual(scaledSource);
    expect(virtual64.problems).toEqual([]);

    const commit64 = buildGeneratedLayoutCommit({
      topo: { ...baseTopo, source: scaledSource },
      virtual: virtual64,
      lib,
      rackDesigns: railProj.rackDesigns,
      existingLayouts: [],
      layoutName: 'rail-64su',
    });
    const layout64 = commit64.layout;
    expect(layout64.assignments).toHaveLength(2_624);

    const targetRack = layout64.assignments.find((a) => a.designId === 'nvl72-800g-compute-rack')!;
    const otherRack = layout64.assignments.find(
      (a) => a.designId === 'nvl72-800g-compute-rack' && a.id !== targetRack.id,
    )!;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reconcileSpy = vi.spyOn(topoTraceMod, 'reconcileLayoutTraces');

    const { doc, container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...railProj, layouts: [layout64] },
        tab: 'layout',
        selected: { layout: layout64.id },
      },
    );

    const c01 = layout64.colos[0]!;
    const c01Plan = computeFloorPlan(c01);
    const selectRackTile = (rackLabel: string) => {
      const rack = layout64.assignments.find((a) => a.label === rackLabel);
      expect(rack, `Expected rack "${rackLabel}"`).toBeDefined();
      const row = c01.rows.find((r) => r.id === rack!.rowId)!;
      const rowRect = c01Plan.rects.get(row.id)!;
      const hitRect = container.queryAll((el) => el.getAttribute('data-row-hit') === row.id)[0];
      expect(hitRect, `Expected row hit area "${row.id}"`).toBeDefined();
      const svg = hitRect!.closest('svg')!;
      const { clientX, clientY } = planPointToClient(
        svg as unknown as SVGSVGElement,
        rowRect.x + rowRect.widthMm / 2,
        rowRect.y + (rack!.startTile + 0.5) * row.tileWidthMm,
      );
      act(() => {
        hitRect!.dispatch('pointerdown', { button: 0, clientX, clientY });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX, clientY });
      });
    };

    const reconcilesAfterMount = reconcileSpy.mock.calls.length;
    expect(reconcilesAfterMount).toBe(1);

    clickButton(container, 'Tracing');
    expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterMount);

    selectRackTile(targetRack.label);
    clickButton(container, `Set A = ${targetRack.label}`);
    expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterMount);

    const tClickTrace0 = performance.now();
    clickButton(container, '⌖ Trace');
    expect(performance.now() - tClickTrace0).toBeLessThan(500);
    expect(useTraces.getState().traces).toHaveLength(1);
    expect(container.textContent).toContain('90 links traced.');
    expect(container.textContent).toContain(`${targetRack.label} → all · 33 devices`);

    const reconcilesAfterAdd = reconcileSpy.mock.calls.length;

    const findRackHeaderGroup = () =>
      container.queryAll(
        (el) =>
          el.tagName === 'g' &&
          el.style.getPropertyValue('cursor') === 'pointer' &&
          el.textContent.includes(targetRack.label),
      )[0];

    const collapsedHeader = findRackHeaderGroup()!;
    expect(collapsedHeader).toBeDefined();
    expect(collapsedHeader.textContent).toContain('▸ ');

    const tExpand0 = performance.now();
    act(() => {
      collapsedHeader.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, clientX: 40, clientY: 40 });
      collapsedHeader.dispatch('click', { button: 0, clientX: 40, clientY: 40 });
    });
    expect(performance.now() - tExpand0).toBeLessThan(500);
    expect(findRackHeaderGroup()!.textContent).toContain('▾ ');
    expect(container.textContent).toContain('A · GPU01');
    expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);

    const headerForDrag = findRackHeaderGroup()!;
    const tDrag0 = performance.now();
    act(() => {
      headerForDrag.dispatch('pointerdown', { button: 0, clientX: 50, clientY: 50 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 80, clientY: 70 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 110, clientY: 95 });
      doc.defaultView.dispatch('pointerup', { button: 0, clientX: 110, clientY: 95 });
    });
    expect(performance.now() - tDrag0).toBeLessThan(500);
    const activeTraceId = useTraces.getState().traces[0]!.id;
    expect(useTraces.getState().offsets[activeTraceId]?.[`${targetRack.id}@0`]).toEqual({ dx: 60, dy: 45 });
    expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);

    const traceItem = container.queryAll((el) => el.classList.contains('palette-item'))[0]!;
    expect(traceItem).toBeDefined();
    click(traceItem);
    expect(useTraces.getState().openId).toBeUndefined();

    const tSwitch0 = performance.now();
    selectRackTile(otherRack.label);
    clickButton(container, 'Cabling');
    clickButton(container, 'Layout');
    clickButton(container, 'Tracing');
    expect(performance.now() - tSwitch0).toBeLessThan(1000);
    expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);
    expect(errSpy).not.toHaveBeenCalled();
  }, 20_000);
});

describe('LayoutModule DC overview colo double-click and trace lifecycle', () => {
  const qsfpddSwitch = device({
    id: 'sw-qsfpdd',
    name: 'QSFP-DD Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
  });

  const buildSwitchRack = (id: string, name: string, abbr: string): RackDesign =>
    rackDesign({
      id,
      name,
      abbr,
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw-1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
    });

  const buildWiredLayout = (id: string, name: string): DcLayout => ({
    ...withColo(newLayout(id, name), {
      rows: [
        {
          id: 'row-1',
          name: 'Row 1',
          tileCount: 12,
          tileWidthMm: 600,
          tileDepthMm: 1200,
          powerBudgetKw: 400,
          frontFacing: 'west',
        },
      ],
      sequence: ['row-1'],
    }),
    assignments: [
      { id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
      { id: 'r-2', rowId: 'row-1', startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
    ],
    crossCables: [
      {
        id: 'xc-1',
        mediaId: 'dac-400g-qsfpdd',
        from: [{ assignmentId: 'r', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        to: [{ assignmentId: 'r-2', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      },
    ],
  });

  const selectRackOnPlan = (container: FakeElement, label: string) => {
    clickRackOnCanvas(container, label);
  };

  const getCanvasTitle = (container: FakeElement): string | undefined =>
    container.querySelector('.canvas-toolbar')?.querySelector('h2')?.textContent;

  const getSidebarTraceNames = (container: FakeElement): string[] => {
    const palette = container.queryAll((el) => el.classList.contains('palette'))[0];
    if (!palette) return [];
    return palette
      .queryAll((el) => el.classList.contains('palette-item'))
      .map((item) => item.queryAll((c) => c.classList.contains('sidebar-item-name'))[0]?.textContent ?? '');
  };

  it('opens a colo floor plan on real browser double-click with pointer capture and jitter while suppressing post-drag and modifier double-clicks', async () => {
    const view = await mountLayoutModule({ project: project(), tab: 'layout' });
    const { doc, container, getState } = view;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findToolbarBtn = (label: string): FakeElement | undefined =>
      container
        .querySelector('.canvas-toolbar')
        ?.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const clickTopDcRow = (name: string) => {
      const row = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes(name),
      )[0]!;
      click(row);
    };

    const getColoHitRect = (coloId: string): FakeElement => {
      const group = container.querySelector(`[data-colo-id="${coloId}"]`);
      expect(group).not.toBeNull();
      const rect = group!.querySelector('rect');
      expect(rect).not.toBeNull();
      return rect!;
    };

    try {
      clickButton(container, (el) => el.closest('.sidebar') !== null && el.textContent.trim() === '+ New');
      click(findToolbarBtn('+ Colo')!);
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);

      let click1Result!: { upTarget: FakeElement; clickTarget: FakeElement | null };
      let click2Result!: { upTarget: FakeElement; clickTarget: FakeElement | null };
      act(() => {
        click1Result = doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 1,
          fromX: 240,
          fromY: 220,
        });
      });
      expect(click1Result.clickTarget?.closest('[data-colo-id="colo-1"]')).not.toBeNull();
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        click2Result = doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 2,
          fromX: 240,
          fromY: 220,
        });
      });
      expect(click2Result.clickTarget?.closest('[data-colo-id="colo-1"]')).not.toBeNull();
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle(container)).toBe('New DC layout › C01');
      expect(findToolbarBtn('+ Colo')).toBeUndefined();

      clickTopDcRow('New DC layout');
      while (!findToolbarBtn('−')?.disabled) {
        click(findToolbarBtn('−')!);
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      const c2Before = structuredClone(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!);
      const pastLenBefore = getState().past.length;
      getState().bindFile({ name: 'campus.dclab.json' }, getState().project);

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-2'), {
          clickCount: 1,
          fromX: 400,
          fromY: 220,
          moves: [{ x: 403, y: 222 }],
        });
      });
      expect(getState().project).toBe(getState().savedProject);
      expect(getState().past).toHaveLength(pastLenBefore);

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-2'), {
          clickCount: 2,
          fromX: 403,
          fromY: 222,
          moves: [{ x: 401, y: 220 }],
        });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle(container)).toBe('New DC layout › C02');
      expect(getState().project).toBe(getState().savedProject);
      expect(getState().past).toHaveLength(pastLenBefore);
      expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')).toEqual(c2Before);

      clickTopDcRow('New DC layout');
      click(findToolbarBtn('⟳ 90°')!);
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1, ctrlKey: true });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2, ctrlKey: true });
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1 });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2 });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle(container)).toBe('New DC layout › C01');

      clickTopDcRow('New DC layout');
      for (let i = 0; i < 3; i++) click(findToolbarBtn('⟳ 90°')!);
      expect(getState().project.layouts[0]!.viewRotation ?? 0).toBe(0);
      click(container.querySelector('.zoom-level')!);

      const xBeforeCancel = getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x;
      act(() => {
        const hitRect = getColoHitRect('colo-1');
        hitRect.dispatch('pointerdown', { pointerId: 7, button: 0, buttons: 1, clientX: 100, clientY: 100 });
        const captured = doc.pointerCaptures.get(7) ?? hitRect;
        captured.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 220, clientY: 100 });
        captured.dispatch('pointercancel', { pointerId: 7, clientX: 220, clientY: 100 });
      });
      expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x).toBe(xBeforeCancel);

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1, fromX: 100, fromY: 100 });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 2,
          fromX: 100,
          fromY: 100,
          moves: [{ x: 220, y: 100 }],
        });
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x).toBeGreaterThan(xBeforeCancel);

      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1, fromX: 220, fromY: 100 });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2, fromX: 220, fromY: 100 });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle(container)).toBe('New DC layout › C01');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('purges deleted layout traces on Sidebar Delete -> + New while preserving other layout traces and pruning deleted racks', async () => {
    const torRack = buildSwitchRack('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRack('leaf-rack', 'Leaf Rack', 'LEAF');
    const layout1 = buildWiredLayout('dc-layout', 'New DC layout');
    const layout2 = buildWiredLayout('dc-layout-2', 'Hall 2');

    const view = await mountLayoutModule({
      project: project({ devices: [qsfpddSwitch], rackDesigns: [torRack, leafRack], layouts: [layout1, layout2] }),
      tab: 'layout',
      selected: { layout: 'dc-layout-2' },
    });
    const { container, getState } = view;

    clickButton(container, 'Tracing');
    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    clickButton(container, '⌖ Trace');
    expect(getCanvasTitle(container)).toBe('Hall 2 — Row1-01 → all');

    const findLayoutItem = (title: string) =>
      container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes(title),
      )[0]!;

    click(findLayoutItem('New DC layout'));
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    clickButton(container, 'Tracing');
    expect(getSidebarTraceNames(container)).toEqual([]);

    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    clickButton(container, '⌖ Trace');
    expect(useTraces.getState().traces).toHaveLength(2);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');

    click(findLayoutItem('New DC layout'));
    clickButton(container, (el) => el.getAttribute('aria-label') === 'Delete');
    expect(useTraces.getState().traces.map((t) => t.layoutId)).toEqual(['dc-layout-2']);
    expect(useTraces.getState().openId).toBeUndefined();

    clickButton(container, '+ New');
    expect(getState().selected.layout).toBe('dc-layout');
    expect(getCanvasTitle(container)).toBe('New DC layout');
    clickButton(container, 'Tracing');
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');

    const hall2Colo = findLayoutItem('Hall 2').nextSibling as FakeElement;
    click(hall2Colo);
    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getCanvasTitle(container)).toBe('Hall 2');

    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0]!.disabled).toBe(
      false,
    );

    act(() => {
      getState().update('layouts', 'dc-layout-2', (l) => ({
        ...l,
        assignments: l.assignments.filter((a) => a.id !== 'r'),
      }));
    });
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0]!.disabled).toBe(
      true,
    );
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⇄')[0]!.disabled).toBe(true);
  });

  it('reconciles saved traces on cable removal, rack relabeling, and peer rack deletion without leaving 0-cable traces', async () => {
    const torRack = buildSwitchRack('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRack('leaf-rack', 'Leaf Rack', 'LEAF');
    const base = buildWiredLayout('dc-layout', 'New DC layout');
    const twoPeerLayout: DcLayout = {
      ...withColo(base, {
        rows: base.colos[0]!.rows.map((r) => ({ ...r, tileCount: 4 })),
      }),
      assignments: [
        ...base.assignments,
        { id: 'r-3', rowId: 'row-1', startTile: 2, designId: 'leaf-rack', label: 'Row1-03' },
      ],
      crossCables: [
        ...(base.crossCables ?? []),
        {
          id: 'xc-2',
          mediaId: 'dac-400g-qsfpdd',
          from: [{ assignmentId: 'r', placementId: 'sw-1', portRef: 'qsfpdd/2', connector: 1 }],
          to: [{ assignmentId: 'r-3', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    };

    const view = await mountLayoutModule({
      project: project({
        devices: [qsfpddSwitch],
        rackDesigns: [
          {
            ...torRack,
            crossRack: [
              ...(torRack.crossRack ?? []),
              { placementId: 'sw-1', portRef: 'qsfpdd/2', connector: 1 },
            ],
          },
          leafRack,
        ],
        layouts: [twoPeerLayout],
      }),
      tab: 'layout',
      selected: { layout: 'dc-layout' },
    });
    const { container, getState } = view;

    clickButton(container, 'Tracing');
    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    clickButton(container, '⌖ Trace');
    act(() => {
      useTraces.getState().setOffset('trace', 'r@0', { dx: 25, dy: 15 });
    });

    const getSidebarTraceBadges = () =>
      container
        .queryAll((el) => el.classList.contains('palette'))[0]
        ?.queryAll((el) => el.classList.contains('palette-item'))
        .map((item) => item.queryAll((c) => c.classList.contains('badge'))[0]?.textContent ?? '') ?? [];

    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getSidebarTraceBadges()).toEqual(['2']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');
    expect(container.textContent).toContain('Row1-01 → all · 3 devices · 2 cables · 2 ports');

    act(() => {
      getState().update('layouts', 'dc-layout', (l) => ({
        ...l,
        crossCables: (l.crossCables ?? []).filter((c) => c.id !== 'xc-1'),
        assignments: l.assignments.map((a) => (a.id === 'r' ? { ...a, label: 'Core-01' } : a)),
      }));
    });
    expect(getSidebarTraceNames(container)).toEqual(['Core-01 → all']);
    expect(getSidebarTraceBadges()).toEqual(['1']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Core-01 → all');
    expect(container.textContent).toContain('Core-01 → all · 2 devices · 1 cables · 1 ports');
    expect(container.textContent).not.toContain('Row1-02');

    act(() => {
      getState().update('layouts', 'dc-layout', (l) => ({
        ...l,
        assignments: l.assignments.filter((a) => a.id !== 'r-3'),
      }));
    });
    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(useTraces.getState().offsets).toEqual({});
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');
  });

  it('hides floor-plan edit and view controls and blocks floor-plan shortcuts while a Topo tracing diagram is open', async () => {
    const torRack = buildSwitchRack('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRack('leaf-rack', 'Leaf Rack', 'LEAF');
    const initialLayout: DcLayout = {
      ...withColo(newLayout('dc-layout', 'New DC layout'), {
        rows: [
          {
            id: 'row-1',
            name: 'Row1',
            tileCount: 12,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 400,
            frontFacing: 'west',
          },
        ],
        sequence: ['row-1'],
      }),
      assignments: [
        { id: 'r-1', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'C01-Row1-01' },
        { id: 'r-3', rowId: 'row-1', startTile: 2, designId: 'leaf-rack', label: 'C01-Row1-03' },
      ],
    };

    const view = await mountLayoutModule({
      project: project({ devices: [qsfpddSwitch], rackDesigns: [torRack, leafRack], layouts: [initialLayout] }),
      tab: 'layout',
      selected: { layout: 'dc-layout' },
    });
    const { doc, container, getState } = view;
    act(() => {
      getState().update('layouts', 'dc-layout', (l) => ({
        ...l,
        crossCables: [
          {
            id: 'xc-1',
            mediaId: 'dac-400g-qsfpdd',
            from: [{ assignmentId: 'r-1', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
            to: [{ assignmentId: 'r-3', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
          },
        ],
      }));
    });

    const getToolbarButtons = () => {
      const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0];
      return (toolbar?.queryAll((el) => el.tagName === 'BUTTON') ?? []).map((b) => [b.textContent.trim(), b.disabled] as const);
    };

    clickButton(container, 'Tracing');
    selectRackOnPlan(container, 'C01-Row1-01');
    clickButton(container, 'Set A = C01-Row1-01');
    selectRackOnPlan(container, 'C01-Row1-03');
    clickButton(container, 'Set B = C01-Row1-03');

    expect(getToolbarButtons()).toEqual([
      ['+ Add ▾', false],
      ['Duplicate', false],
      ['Delete', false],
      ['Undo', false],
      ['Export SVG', false],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['View 4/4 ▾', false],
      ['⟲', false],
      ['⟳ 90°', false],
      ['−', false],
      ['100%', false],
      ['+', false],
      ['⤢', false],
    ]);

    clickButton(container, '⌖ Trace');
    expect(getCanvasTitle(container)).toBe('New DC layout — C01-Row1-01 → C01-Row1-03');
    expect(getSidebarTraceNames(container)).toEqual(['C01-Row1-01 → C01-Row1-03']);
    expect(getToolbarButtons()).toEqual([
      ['Export SVG', false],
      ['Hide pass-through', false],
      ['↺ Reset layout', true],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['−', false],
      ['100%', false],
      ['+', false],
      ['⤢', false],
    ]);

    const setABtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Set A'))[0]!;
    const setBBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Set B'))[0]!;
    const swapBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⇄')[0]!;
    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⌖ Trace')[0]!;
    expect(setABtn.textContent.trim()).toBe('Set A');
    expect(setABtn.disabled).toBe(true);
    expect(setBBtn.textContent.trim()).toBe('Set B');
    expect(setBBtn.disabled).toBe(true);
    expect(swapBtn.disabled).toBe(false);
    expect(traceBtn.disabled).toBe(false);

    act(() => {
      useTraces.getState().setOffset('trace', 'r-1@0', { dx: 48, dy: 24 });
    });
    expect(
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]?.disabled,
    ).toBe(false);

    const pastBeforeKeys = getState().past.length;
    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'Delete' });
      doc.defaultView.dispatch('keydown', { key: 'd', ctrlKey: true });
      doc.defaultView.dispatch('keydown', { key: 'd', metaKey: true });
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
      doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true });
    });

    const liveLayoutDuringTrace = getState().project.layouts[0]!;
    expect(liveLayoutDuringTrace.assignments.map((a) => a.label)).toEqual(['C01-Row1-01', 'C01-Row1-03']);
    expect(liveLayoutDuringTrace.crossCables).toHaveLength(1);
    expect(getState().past.length).toBe(pastBeforeKeys);
    expect(useTraces.getState().offsets.trace).toEqual({ 'r-1@0': { dx: 48, dy: 24 } });

    clickButton(container, '↺ Reset layout');
    expect(useTraces.getState().offsets.trace).toEqual({});

    click(container.queryAll((el) => el.classList.contains('palette-item'))[0]!);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(getToolbarButtons()).toEqual([
      ['+ Add ▾', false],
      ['Duplicate', false],
      ['Delete', false],
      ['Undo', false],
      ['Export SVG', false],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['View 4/4 ▾', false],
      ['⟲', false],
      ['⟳ 90°', false],
      ['−', false],
      ['35%', false],
      ['+', false],
      ['⤢', false],
    ]);

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'd', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.assignments.map((a) => a.label)).toEqual([
      'C01-Row1-01',
      'C01-Row1-03',
      'C01-Row1-04',
    ]);
    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'Delete' });
    });
    expect(getState().project.layouts[0]!.assignments.map((a) => a.label)).toEqual(['C01-Row1-01', 'C01-Row1-03']);
    expect(getSidebarTraceNames(container)).toEqual(['C01-Row1-01 → C01-Row1-03']);
  });

  it('opens the DC Layout inspector at 640 px with its own resizable and resettable width', async () => {
    const layout = newLayout('dc-1', 'DC 1');
    const { container } = await mountLayoutModule({
      project: project({ layouts: [layout] }),
      selected: { layout: layout.id },
    });

    const moduleEl = container.querySelector('.module')!;
    expect(Boolean(moduleEl)).toBe(true);
    expect(moduleEl.style.gridTemplateColumns).toBe('minmax(0, 260px) 0 minmax(240px, 1fr) 0 minmax(0, 640px)');

    const inspectorSplitter = container.queryAll(
      (el) => el.getAttribute('role') === 'separator' && el.getAttribute('aria-label') === 'Inspector width',
    )[0]!;
    expect(Boolean(inspectorSplitter)).toBe(true);

    act(() => {
      inspectorSplitter.dispatch('pointerdown', { button: 0, clientX: 800, pointerId: 1 });
    });
    act(() => {
      inspectorSplitter.dispatch('pointermove', { clientX: 700, pointerId: 1 });
    });
    act(() => {
      inspectorSplitter.dispatch('pointerup', { clientX: 700, pointerId: 1 });
    });

    expect(usePreferences.getState().inspectorWidths.layout).toBe(740);
    expect(usePreferences.getState().panes.inspector).toBe(360);
    expect(moduleEl.style.gridTemplateColumns).toBe('minmax(0, 260px) 0 minmax(240px, 1fr) 0 minmax(0, 740px)');

    act(() => {
      inspectorSplitter.dispatch('dblclick', {});
    });

    expect(usePreferences.getState().inspectorWidths.layout).toBeUndefined();
    expect(moduleEl.style.gridTemplateColumns).toBe('minmax(0, 260px) 0 minmax(240px, 1fr) 0 minmax(0, 640px)');
  });

  it('preserves open colo, Cabling/Tracing/Layout mode, and A/B rack picks across module tab switches and layout renames', async () => {
    const { App } = await import('../../app/app');
    const { frame, sw, srv, swRack } = makeOpticalRackFixture();
    const unmarkedRack: RackDesign = { ...swRack, crossRack: [] };
    const layout: DcLayout = {
      ...newLayout('dc-campus', 'Campus West'),
      colos: [
        { ...newColo('colo-1', 'C01', 0, 0), rows: [{ ...newRow('r1', 'Row 1'), tileCount: 6 }], sequence: ['r1'] },
        { ...newColo('colo-2', 'C02', 25_000, 0), rows: [{ ...newRow('r2', 'Row 1'), tileCount: 6 }], sequence: ['r2'] },
      ],
      assignments: [
        { id: 'rk-1', rowId: 'r1', startTile: 0, designId: unmarkedRack.id, label: 'C01-Row1-01' },
        { id: 'rk-2', rowId: 'r1', startTile: 1, designId: unmarkedRack.id, label: 'C01-Row1-02' },
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doc, container, getState } = await renderModule(<App />, {
      project: project({
        name: 'Tab Roundtrip Project',
        devices: [sw, srv],
        racks: [frame],
        rackDesigns: [unmarkedRack],
        layouts: [layout],
      }),
      tab: 'layout',
      selected: { layout: layout.id, designer: unmarkedRack.id },
    });

    clickColoInSidebar(container, 'C01');
    expect(getCanvasTitle(container)).toBe('Campus West › C01');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C01']);
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);

    clickButton(container, 'Cabling');
    clickRackOnCanvas(container, 'C01-Row1-01');
    clickButton(container, 'Set A = C01-Row1-01');
    clickRackOnCanvas(container, 'C01-Row1-02');
    clickButton(container, 'Set B = C01-Row1-02');
    expect(container.textContent).toContain('No cross-rack connectors in this rack (mark them in the Rack Designer cabling view).');

    clickButton(container, 'Rack Designer');
    expect(getState().tab).toBe('designer');
    clickButton(container, 'Cabling');
    act(() => {
      getState().update('rackDesigns', unmarkedRack.id, (d) => ({
        ...d,
        crossRack: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
      }));
    });

    clickButton(container, 'DC Layout');
    expect(getState().tab).toBe('layout');
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Campus West › C01');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C01']);
    expect(container.textContent).toContain('Cross-rack cabling');
    const sideHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(sideHeads[0]).toContain('C01-Row1-01 · Net Rack');
    expect(sideHeads[1]).toContain('C01-Row1-02 · Net Rack');
    expect(container.textContent).not.toContain('No cross-rack connectors in this rack');
    const crossPorts = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === '1',
    );
    expect(crossPorts).toHaveLength(2);

    clickButton(container, 'Tracing');
    clickRackOnCanvas(container, 'C01-Row1-01');
    clickButton(container, 'Set A = C01-Row1-01');
    clickRackOnCanvas(container, 'C01-Row1-02');
    clickButton(container, 'Set B = C01-Row1-02');

    clickButton(container, 'Racks');
    clickButton(container, 'DC Layout');
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Campus West › C01');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C01']);
    expect(container.textContent).toContain('Topo tracing');
    const traceHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(traceHeads[0]).toContain('C01-Row1-01 · Net Rack');
    expect(traceHeads[1]).toContain('C01-Row1-02 · Net Rack');

    clickColoInSidebar(container, 'C02');
    clickButton(container, 'Layout');
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Campus West › C02');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C02']);

    clickButton(container, 'Devices');
    clickButton(container, 'DC Layout');
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Campus West › C02');
    expect(getActiveSidebarLabels(container)).toEqual(['sub:C02']);

    act(() => {
      getState().renameItem('layouts', 'dc-campus', 'dc-west');
    });
    expect(getCanvasTitle(container)).toBe('Campus West › C02');
    clickButton(container, 'Devices');
    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    clickButton(container, 'DC Layout');
    expect(getState().selected.layout).toBe('dc-campus');
    expect(container.querySelector('[data-dc-plan]') === null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Campus West › C02');

    clickButton(container, 'Cabling');
    expect(container.textContent).toContain('Cross-rack cabling');
    act(() => {
      getState().commitGeneratedLayout(newLayout('generated-dc', 'Generated DC'), 'missing-topo', '');
    });
    expect(getState().selected.layout).toBe('generated-dc');
    expect(container.querySelector('[data-dc-plan]') !== null).toBe(true);
    expect(getCanvasTitle(container)).toBe('Generated DC');
    expect(container.textContent).not.toContain('Cross-rack cabling');

    clickColoInSidebar(container, 'C01');
    clickButton(container, 'Cabling');
    expect(container.textContent).toContain('Cross-rack cabling');
    act(() => {
      getState().setProject(project({ name: 'Fresh Project', layouts: [newLayout('dc-campus', 'Fresh DC')] }));
    });
    expect(getCanvasTitle(container)).toBe('Fresh DC');
    const clearedHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(clearedHeads.every((t) => t.includes('not set'))).toBe(true);
    clickButton(container, 'Layout');
    expect(container.querySelector('[data-dc-plan]') !== null).toBe(true);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('mounts a remembered large colo floor plan directly at low-zoom LOD on tab return without a 100 % pass', async () => {
    const { App } = await import('../../app/app');
    const { frame, sw, srv, swRack } = makeOpticalRackFixture();
    const baseColo = newColo('colo-1', 'C01', 0, 0);
    const largeColo: Colo = {
      ...baseColo,
      room: { widthMm: 50_000, depthMm: 20_000 },
      whitespace: { x: 1000, y: 1000, widthMm: 48_000, depthMm: 18_000 },
      rows: [{ ...newRow('r1', 'Row 1'), tileCount: 6 }],
      sequence: ['r1'],
    };
    const layout: DcLayout = {
      ...newLayout('dc-large', 'Large Campus'),
      colos: [largeColo],
      assignments: [{ id: 'rk-1', rowId: 'r1', startTile: 0, designId: swRack.id, label: 'C01-Row1-01' }],
    };

    const { container } = await renderModule(<App />, {
      project: project({
        name: 'Large Tab Return Project',
        devices: [sw, srv],
        racks: [frame],
        rackDesigns: [swRack],
        layouts: [layout],
      }),
      tab: 'layout',
      selected: { layout: layout.id, designer: swRack.id },
    });

    clickColoInSidebar(container, 'C01');
    expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

    clickButton(container, 'Rack Designer');

    const renderedRows: string[] = [];
    setRowRenderListener((rowId) => renderedRows.push(rowId));
    try {
      clickButton(container, 'DC Layout');
    } finally {
      setRowRenderListener(undefined);
    }

    expect(renderedRows).toEqual(['r1']);
    expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');
    expect(container.querySelector('.canvas-zoom')?.style.zoom).toBe('0.25');
    expect(container.querySelector('[data-rack-assignment]') === null).toBe(true);
  });

  it('offers the actual fittable rack count for double-wide racks and omits newly covered tiles from skipped output', async () => {
    const frame2T = rackFrame({ id: 'frame-2t', name: 'Wide Rack 48RU', widthMm: 1200, depthMm: 1200, units: 48 });
    const design2T = rackDesign({ id: 't0-wide', name: 'T0 Leaf', abbr: 'T0', templateId: frame2T.id });
    const r1 = newRow('r1', 'Row 1');
    const layoutInit = withColo(newLayout('dc-wide', 'Wide Layout'), {
      rows: [r1],
      sequence: [r1.id],
    });

    const { doc, container, getState } = await mountLayoutModule({
      project: project({ racks: [frame2T], rackDesigns: [design2T], layouts: [layoutInit] }),
      tab: 'layout',
      selected: { layout: layoutInit.id },
    });

    clickColoInSidebar(container, 'C01');
    const zoomBtn = container.querySelector('.zoom-level');
    if (zoomBtn && zoomBtn.textContent.trim() !== '100%') click(zoomBtn);

    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    const plan = computeFloorPlan(layoutInit.colos[0]!);
    const r1Rect = plan.rects.get(r1.id)!;
    const rowHit = svg.querySelector(`[data-row-hit="${r1.id}"]`)!;
    const ptTile = (tile: number) =>
      planPointToClient(svg as unknown as SVGSVGElement, r1Rect.x + r1Rect.widthMm / 2, r1Rect.y + (tile + 0.5) * r1.tileWidthMm);

    act(() => {
      doc.browserPointerClickSequence(rowHit, { fromX: ptTile(0).clientX, fromY: ptTile(0).clientY });
    });
    act(() => {
      doc.browserPointerClickSequence(rowHit, { fromX: ptTile(19).clientX, fromY: ptTile(19).clientY, shiftKey: true });
    });
    expect(container.textContent).toContain('20 tiles selected · 20 free');

    const paletteItem = container.queryAll(
      (el) => el.classList.contains('palette-item') && el.textContent.includes('T0 · T0 Leaf'),
    )[0]!;
    click(paletteItem);

    const assignBtn = container.querySelector('.palette-action button')!;
    expect(assignBtn.textContent.trim()).toBe('Assign 10 racks');
    expect(assignBtn.disabled).toBe(false);

    click(assignBtn);

    expect(getState().project.layouts[0]!.assignments).toHaveLength(10);
    const paletteMsgs = container
      .queryAll((el) => el.tagName === 'P' && el.classList.contains('pad') && Boolean(el.closest('.palette')))
      .map((p) => p.textContent.trim());
    expect(paletteMsgs).toEqual(['10 racks assigned']);

    act(() => {
      getState().undo();
    });
    act(() => {
      doc.browserPointerClickSequence(rowHit, { fromX: ptTile(19).clientX, fromY: ptTile(19).clientY });
    });
    const assignAfter = container.querySelector('.palette-action button')!;
    expect(assignAfter.textContent.trim()).toBe('Assign rack');
    expect(assignAfter.disabled).toBe(true);
    expect(container.querySelector('.palette-action .muted')?.textContent.trim()).toBe('no room in selected tiles');
  });
});
