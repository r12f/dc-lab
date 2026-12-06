import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newPlacement } from '../../domain/design/placement';
import type { DeviceDefinition } from '../../domain/device/types';
import { buildLayoutDerived } from '../../domain/layout/derived';
import { addDoor } from '../../domain/layout/doors';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import { floorWarnings } from '../../domain/layout/floor-plan';
import * as metricsMod from '../../domain/layout/metrics';
import { buildDcBomGroups } from '../../domain/layout/metrics';
import type { DesignLookup } from '../../domain/layout/tiles';
import type { DcLayout } from '../../domain/layout/types';
import { Library } from '../../domain/library/library';
import { parseVirtual } from '../../domain/topo/virtual';
import { useAppStore } from '../../state/store';
import { device, library, project, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { loadExampleProject } from '../../test/examples';
import { click, findByLabel, renderModule, selectOptionsOf, setCheckbox, setInputValue, setSelectValue } from '../../test/ui';
import { buildGeneratedLayoutCommit } from '../topo/generate-layout-dialog';
import { LayoutCanvas } from './layout-canvas';
import { DcInspector, LayoutInspector } from './layout-inspector';
import { LayoutToolbar } from './layout-toolbar';
import type { LayoutSelection } from './selection';
import { useLayoutEditor, type LayoutEditor } from './use-layout-editor';

afterEach(() => {
  vi.restoreAllMocks();
});

const noopLayoutEditor: LayoutEditor = {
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
};

function renderFacilityInspector(
  devices: DeviceDefinition[],
  facilities: ReturnType<typeof newFacility>[],
  selectedIds: string[],
): string {
  const layout = withColo(newLayout('dc-layout', 'New DC layout'), { facilities });
  const lib = library({ devices, layouts: [layout] });
  const designs = () => undefined;
  const derived = buildLayoutDerived(lib, designs, layout);
  return renderToStaticMarkup(
    <LayoutInspector
      lib={lib}
      designs={designs}
      layout={layout}
      derived={derived}
      coloId="colo-1"
      editor={noopLayoutEditor}
      selection={{ kind: 'facility', ids: selectedIds }}
      onSelect={() => {}}
    />,
  );
}

describe('LayoutInspector facility item selector empty-state guidance', () => {
  const pdu = newFacility('pdu-1', 'pdu', 200, 200, 'PDU 1');
  const pdu2 = newFacility('pdu-2', 'pdu', 200, 1200, 'PDU 2');
  const cooling = newFacility('cooling-1', 'cooling', 1600, 200, 'CRAH 1');
  const other = newFacility('other-1', 'other', 3000, 200, 'Facility 1');

  const rackPdu = device({ id: 'rack-pdu', name: 'Vertical Rack PDU', category: 'pdu' });
  const floorPdu = device({
    id: 'floor-pdu',
    name: 'Floor DC PDU',
    category: 'dc-pdu',
    power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
  });
  const chiller = device({
    id: 'chiller-1',
    name: 'In-Row Chiller',
    category: 'chiller',
    cooling: { capacityKw: 40, pumpW: 500 },
  });
  const cdu = device({
    id: 'cdu-1',
    name: 'CDU Sidecar 110kW',
    category: 'cdu',
    cooling: { capacityKw: 110, pumpW: 500 },
  });

  it('explains the PDU (room-level) category when no room-level PDU device exists', () => {
    const html = renderFacilityInspector([], [pdu], [pdu.id]);
    expect(html).toContain('DC PDU item');
    expect(html).toContain('(none)');
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
  });

  it('keeps showing the PDU hint when the project only contains rack-level PDUs', () => {
    const html = renderFacilityInspector([rackPdu], [pdu], [pdu.id]);
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
    expect(html).not.toContain(rackPdu.name);
  });

  it('explains the Chiller or CDU categories when no cooling device exists', () => {
    const html = renderFacilityInspector([], [cooling], [cooling.id]);
    expect(html).toContain('Cooling item');
    expect(html).toContain('(none)');
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to Chiller or CDU.');
  });

  it('hides the PDU hint once a room-level PDU exists while still guiding cooling facilities', () => {
    const pduHtml = renderFacilityInspector([floorPdu], [pdu, cooling], [pdu.id]);
    expect(pduHtml).toContain(floorPdu.name);
    expect(pduHtml).not.toContain('No matching devices yet.');

    const coolingHtml = renderFacilityInspector([floorPdu], [pdu, cooling], [cooling.id]);
    expect(coolingHtml).toContain('No matching devices yet. Create a device in Devices with Category set to Chiller or CDU.');
  });

  it('hides the cooling hint when either a Chiller or a CDU device exists while still guiding PDU facilities', () => {
    const chillerHtml = renderFacilityInspector([chiller], [pdu, cooling], [cooling.id]);
    expect(chillerHtml).toContain(chiller.name);
    expect(chillerHtml).not.toContain('No matching devices yet.');

    const cduHtml = renderFacilityInspector([cdu], [pdu, cooling], [cooling.id]);
    expect(cduHtml).toContain(cdu.name);
    expect(cduHtml).not.toContain('No matching devices yet.');

    const pduHtml = renderFacilityInspector([chiller, cdu], [pdu, cooling], [pdu.id]);
    expect(pduHtml).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
  });

  it('shows the hint for multi-selected same-kind facilities and omits it for Other or mixed-kind selections', () => {
    const multiPduHtml = renderFacilityInspector([], [pdu, pdu2], [pdu.id, pdu2.id]);
    expect(multiPduHtml).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');

    const otherHtml = renderFacilityInspector([], [other], [other.id]);
    expect(otherHtml).not.toContain('No matching devices yet.');
    expect(otherHtml).not.toContain('DC PDU item');
    expect(otherHtml).not.toContain('Cooling item');

    const mixedHtml = renderFacilityInspector([], [pdu, cooling], [pdu.id, cooling.id]);
    expect(mixedHtml).not.toContain('No matching devices yet.');
    expect(mixedHtml).not.toContain('DC PDU item');
    expect(mixedHtml).not.toContain('Cooling item');
  });
});

function commitInspectorInput(input: FakeElement, next: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, next);
  act(() => {
    input.blur();
  });
}

function typeDigitsAndBlur(input: FakeElement, text: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, '');
  for (let i = 1; i <= text.length; i++) {
    setInputValue(input, text.slice(0, i));
  }
  act(() => {
    input.blur();
  });
}

function findInputsByLabelPrefix(scope: FakeElement, prefix: string, exact = false): FakeElement[] {
  return scope
    .queryAll((el) => {
      if (el.tagName !== 'LABEL') return false;
      const caption = (el.querySelector('span')?.textContent ?? el.firstChild?.textContent ?? '').trim();
      return exact ? caption === prefix : caption.startsWith(prefix);
    })
    .map((lbl) => lbl.queryAll((el) => el.tagName === 'INPUT')[0])
    .filter((el): el is FakeElement => el !== undefined);
}

describe('LayoutInspector room resize and floating tray clamping', () => {
  it('clamps FacilityForm X/Y edits inside the room and updates warnings on Room width mm shrink', async () => {
    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const initLayout: DcLayout = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      facilities: [{ ...newFacility('pdu-1', 'pdu', 9500, 400, 'PDU 1') }],
    });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;
    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
          setSelExternal = setSel;
          return (
            <LayoutInspector
              lib={lib}
              designs={() => undefined}
              layout={layout}
              editor={editor}
              selection={sel}
              onSelect={setSel}
            />
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [initLayout] }) },
    );

    const roomWidthInput = findInputsByLabelPrefix(container, 'Room width mm')[0]!;
    commitInspectorInput(roomWidthInput, '5000');

    const afterShrink = getState().project.layouts[0]!;
    expect(afterShrink.colos[0]!.room.widthMm).toBe(5000);
    expect(afterShrink.colos[0]!.doors[0]!.offsetMm).toBe(3800);
    expect(afterShrink.colos[0]!.facilities[0]!.x).toBe(3800);

    const warnTexts = container.queryAll((el) => el.tagName === 'P' && el.className === 'warn').map((el) => el.textContent);
    expect(warnTexts).toContain('Rack area extends outside the room (5000 × 16000 mm)');

    const facilityXInput = findInputsByLabelPrefix(container, 'X mm')[1]!;
    commitInspectorInput(facilityXInput, '12000');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.x).toBe(3800);
    expect(facilityXInput.value).toBe('3800');

    act(() => {
      setSelExternal({ kind: 'door', ids: [afterShrink.colos[0]!.doors[0]!.id] });
    });
    const doorOffsetInput = findInputsByLabelPrefix(container, 'Offset mm (of 5000)')[0]!;
    expect(doorOffsetInput.value).toBe('3800');
  });

  it('clamps Floating tray Y mm (north edge) inside the room when widening Width mm (single and All trays), in canvas/export SVG, and reverts in 1 Undo', async () => {
    const initLayout: DcLayout = withColo(newLayout('l1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [
        newTray('t-aisle', 'a1'),
        newFloatingTray('ft-north', 'r1', 'r2', 2450),
        newFloatingTray('ft-south', 'r1', 'r2', 8000),
      ],
    });

    let capturedEditor!: LayoutEditor;
    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          capturedEditor = editor;
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'tray', ids: ['ft-south'] });
          return (
            <div>
              <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />
              <LayoutInspector lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />
            </div>
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [initLayout] }) },
    );

    expect(getState().past).toHaveLength(0);

    const trayYInput = findInputsByLabelPrefix(container, 'Y mm (north edge)', true)[0]!;
    commitInspectorInput(trayYInput, '15700');
    expect(getState().project.layouts[0]!.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 300,
      y: 15700,
    });
    expect(trayYInput.value).toBe('15700');

    const pastAfterMove = getState().past.length;
    const refAfterMove = getState().project.layouts[0]!;
    act(() => {
      capturedEditor.updateElements('trays', ['ft-south'], { y: 99999 });
      capturedEditor.updateElements('trays', ['ft-south'], { widthMm: 300 });
    });
    expect(getState().past).toHaveLength(pastAfterMove);
    expect(getState().project.layouts[0]).toBe(refAfterMove);

    const trayWidthInput = findInputsByLabelPrefix(container, 'Width mm', true)[1]!;
    commitInspectorInput(trayWidthInput, '2400');

    const afterWiden = getState().project.layouts[0]!;
    expect(getState().past).toHaveLength(pastAfterMove + 1);
    expect(afterWiden.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 2400,
      y: 13600,
    });
    expect(trayWidthInput.value).toBe('2400');
    expect(trayYInput.value).toBe('13600');
    expect(floorWarnings(afterWiden)).toEqual([]);

    const svgDrawing = container.queryAll((el) => el.tagName.toLowerCase() === 'svg' && el.classList.contains('drawing'))[0]!;
    const southTrayRects = svgDrawing.queryAll(
      (el) => el.tagName.toLowerCase() === 'rect' && el.getAttribute('y') === '13600' && el.getAttribute('height') === '2400',
    );
    expect(southTrayRects.length).toBeGreaterThan(0);
    const overflowingRects = svgDrawing.queryAll((el) => {
      if (el.tagName.toLowerCase() !== 'rect') return false;
      const y = Number(el.getAttribute('y'));
      const h = Number(el.getAttribute('height'));
      return y >= 0 && y + h > 16000;
    });
    expect(overflowingRects).toHaveLength(0);

    const exportLib = library(getState().project);
    const exportSvgHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={exportLib}
        designs={() => undefined}
        layout={afterWiden}
        zoom={1}
        forExport
        editor={capturedEditor}
        onSelect={() => {}}
      />,
    );
    expect(exportSvgHtml).toContain('y="13600"');
    expect(exportSvgHtml).toContain('height="2400"');
    expect(exportSvgHtml).not.toContain('y="15700"');

    act(() => {
      capturedEditor.undo();
    });
    expect(getState().past).toHaveLength(pastAfterMove);
    expect(getState().project.layouts[0]!.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 300,
      y: 15700,
    });
    expect(trayWidthInput.value).toBe('300');
    expect(trayYInput.value).toBe('15700');

    const allTraysBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'All trays (3)')[0]!;
    click(allTraysBtn);
    const batchWidthInput = findInputsByLabelPrefix(container, 'Width mm', true)[1]!;
    commitInspectorInput(batchWidthInput, '2400');

    const afterBatch = getState().project.layouts[0]!;
    expect(getState().past).toHaveLength(pastAfterMove + 1);
    expect(afterBatch.colos[0]!.trays).toMatchObject([
      { id: 't-aisle', widthMm: 2400, overId: 'a1' },
      { id: 'ft-north', widthMm: 2400, y: 2450 },
      { id: 'ft-south', widthMm: 2400, y: 13600 },
    ]);
    expect(floorWarnings(afterBatch)).toEqual([]);

    act(() => {
      capturedEditor.undo();
    });
    expect(getState().past).toHaveLength(pastAfterMove);
    expect(getState().project.layouts[0]!.colos[0]!.trays).toMatchObject([
      { id: 't-aisle', widthMm: 600, overId: 'a1' },
      { id: 'ft-north', widthMm: 300, y: 2450 },
      { id: 'ft-south', widthMm: 300, y: 15700 },
    ]);
  });

  it('preserves doors, facilities, and floating trays while typing Room width/depth mm in floor plan and DC overview, and while editing clamping element dimensions', async () => {
    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const initLayout: DcLayout = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [newFloatingTray('ft-1', 'r1', 'r2', 12000)],
      facilities: [newFacility('pdu-1', 'pdu', 17000, 7000, 'PDU 1')],
    });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;
    let capturedEditor!: LayoutEditor;
    const view = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          capturedEditor = editor;
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
          setSelExternal = setSel;
          return (
            <LayoutInspector
              lib={lib}
              designs={() => undefined}
              layout={layout}
              editor={editor}
              selection={sel}
              onSelect={setSel}
            />
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [initLayout] }) },
    );

    const colo = () => view.getState().project.layouts[0]!.colos[0]!;
    const roomWidthInput = findInputsByLabelPrefix(view.container, 'Room width mm', true)[0]!;
    const roomDepthInput = findInputsByLabelPrefix(view.container, 'Room depth mm', true)[0]!;

    typeDigitsAndBlur(roomWidthInput, '24000');
    expect(colo().room).toEqual({ widthMm: 24000, depthMm: 16000 });
    expect(colo().doors[0]!.offsetMm).toBe(9400);
    expect(colo().facilities[0]).toMatchObject({ x: 17000, y: 7000 });
    expect(colo().trays[0]!.y).toBe(12000);
    expect(view.getState().past).toHaveLength(1);

    act(() => roomDepthInput.focus());
    for (const partial of ['', '1', '18', '180', '1800', '18000']) {
      setInputValue(roomDepthInput, partial);
    }
    expect(colo().room.depthMm).toBe(16000);
    act(() => {
      roomDepthInput.dispatch('keydown', { key: 'Enter', bubbles: true });
      roomDepthInput.blur();
    });
    expect(colo().room).toEqual({ widthMm: 24000, depthMm: 18000 });
    expect(colo().facilities[0]).toMatchObject({ x: 17000, y: 7000 });
    expect(colo().trays[0]!.y).toBe(12000);
    expect(view.getState().past).toHaveLength(2);

    act(() => roomWidthInput.focus());
    setInputValue(roomWidthInput, '2');
    act(() => {
      roomWidthInput.dispatch('keydown', { key: 'Escape', bubbles: true });
      roomWidthInput.blur();
    });
    expect(roomWidthInput.value).toBe('24000');
    expect(colo().room.widthMm).toBe(24000);
    expect(colo().doors[0]!.offsetMm).toBe(9400);
    expect(colo().facilities[0]!.x).toBe(17000);

    typeDigitsAndBlur(roomWidthInput, '0');
    expect(roomWidthInput.value).toBe('24000');
    expect(colo().room.widthMm).toBe(24000);
    expect(colo().doors[0]!.offsetMm).toBe(9400);
    expect(colo().facilities[0]!.x).toBe(17000);

    typeDigitsAndBlur(roomWidthInput, '5000');
    expect(colo().room.widthMm).toBe(5000);
    expect(colo().doors[0]!.offsetMm).toBe(3800);
    expect(colo().facilities[0]!.x).toBe(3800);
    act(() => capturedEditor.undo());
    expect(colo().room.widthMm).toBe(24000);
    expect(colo().doors[0]!.offsetMm).toBe(9400);
    expect(colo().facilities[0]!.x).toBe(17000);

    const facWidthInput = findInputsByLabelPrefix(view.container, 'Width mm', true)[1]!;
    act(() => facWidthInput.focus());
    setInputValue(facWidthInput, '15200');
    setInputValue(facWidthInput, '1500');
    act(() => facWidthInput.blur());
    expect(colo().facilities[0]).toMatchObject({ x: 17000, widthMm: 1500 });

    act(() => setSelExternal({ kind: 'door', ids: [colo().doors[0]!.id] }));
    const doorWidthInput = findInputsByLabelPrefix(view.container, 'Width mm', true)[1]!;
    act(() => doorWidthInput.focus());
    setInputValue(doorWidthInput, '18200');
    setInputValue(doorWidthInput, '1800');
    act(() => doorWidthInput.blur());
    expect(colo().doors[0]).toMatchObject({ offsetMm: 9400, widthMm: 1800 });

    act(() => setSelExternal({ kind: 'tray', ids: ['ft-1'] }));
    const trayWidthInput = findInputsByLabelPrefix(view.container, 'Width mm', true)[1]!;
    act(() => trayWidthInput.focus());
    setInputValue(trayWidthInput, '15300');
    setInputValue(trayWidthInput, '600');
    act(() => trayWidthInput.blur());
    expect(colo().trays[0]).toMatchObject({ y: 12000, widthMm: 600 });
    view.unmount();

    const dcView = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function DcHarness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          return (
            <DcInspector
              lib={lib}
              designs={() => undefined}
              layout={layout}
              editor={editor}
              selectedColoIds={[layout.colos[0]!.id]}
              onSelectColos={() => {}}
              onOpenColo={() => {}}
            />
          );
        }
        return <DcHarness />;
      },
      { project: project({ layouts: [initLayout] }) },
    );

    const dcColo = () => dcView.getState().project.layouts[0]!.colos[0]!;
    typeDigitsAndBlur(findInputsByLabelPrefix(dcView.container, 'Room width mm', true)[0]!, '24000');
    typeDigitsAndBlur(findInputsByLabelPrefix(dcView.container, 'Room depth mm', true)[0]!, '18000');
    expect(dcColo().room).toEqual({ widthMm: 24000, depthMm: 18000 });
    expect(dcColo().doors[0]!.offsetMm).toBe(9400);
    expect(dcColo().facilities[0]).toMatchObject({ x: 17000, y: 7000 });
    expect(dcColo().trays[0]!.y).toBe(12000);
    dcView.unmount();
  });
});

describe('LayoutInspector scoped and virtualized Serves list and memoized DC summary', () => {
  it('mounts only visible Serves checkboxes on the 20,992-rack example hall, virtualizes All rows, and skips computeDcMetrics on selection changes', async () => {
    const exampleProj = await loadExampleProject();
    const lib = library(exampleProj);
    const designMap = new Map(exampleProj.rackDesigns.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => designMap.get(id);
    const topo = exampleProj.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: exampleProj.rackDesigns,
      existingLayouts: [],
      layoutName: virtual.name || topo.id,
    });
    const generatedLayout: DcLayout = commit.layout;
    expect(generatedLayout.assignments).toHaveLength(20_992);
    expect(generatedLayout.colos[0]!.rows).toHaveLength(567);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const metricsSpy = vi.spyOn(metricsMod, 'computeDcMetrics');

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;
    const { container } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function InspectorHarness() {
          const layout = useAppStore((s) => s.project.layouts.find((l) => l.id === generatedLayout.id))!;
          const editor = useLayoutEditor(lib, designs, layout);
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'assignment', ids: ['r-1'] });
          setSelExternal = setSel;
          return <LayoutInspector lib={lib} designs={designs} layout={layout} editor={editor} selection={sel} onSelect={setSel} />;
        }
        return <InspectorHarness />;
      },
      { project: { ...exampleProj, layouts: [generatedLayout] } },
    );

    expect(metricsSpy).toHaveBeenCalledTimes(1);

    const servesCheckboxes = () =>
      container
        .queryAll((el) => el.tagName === 'DIV' && el.classList.contains('serves-list'))[0]
        ?.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox') ?? [];

    expect(servesCheckboxes()).toHaveLength(0);

    const t0 = performance.now();
    act(() => {
      setSelExternal({ kind: 'assignment', ids: ['r-2'] });
    });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(servesCheckboxes()).toHaveLength(19);
    expect(servesCheckboxes().filter((cb) => cb.checked)).toHaveLength(15);
    expect(metricsSpy).toHaveBeenCalledTimes(1);

    const tSwitch = performance.now();
    act(() => {
      setSelExternal({ kind: 'assignment', ids: ['r-4'] });
    });
    act(() => {
      setSelExternal({ kind: 'assignment', ids: ['r-2'] });
    });
    expect(performance.now() - tSwitch).toBeLessThan(250);
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).not.toHaveBeenCalled();

    const fullText = container.textContent;
    expect(fullText).toContain('Picked by hand.');
    expect(fullText).toContain('Use adjacent racks');
    expect(fullText).toContain('Group (20 racks) cooling 2200.0 kW vs IT max 2109.6 kW');
    expect(fullText).toContain('R004 (19)');
    expect(fullText).toContain('All rows (10752)');
    expect(fullText).toContain('DC totals');
    expect(fullText).toContain('DC BOM');
    expect(container.queryAll((el) => el.tagName === 'DIV' && el.classList.contains('inspector-table-scroll')).length).toBeGreaterThanOrEqual(2);

    const allRowsBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('All rows (10752)'))[0]!;
    expect(allRowsBtn).toBeDefined();
    click(allRowsBtn);

    expect(servesCheckboxes().length).toBeLessThanOrEqual(24);
    const servesListEl = container.queryAll((el) => el.tagName === 'DIV' && el.classList.contains('serves-list'))[0]!;
    expect(servesListEl.textContent).toContain('R004-01 · R004');
    expect(servesListEl.textContent).not.toContain('R564-42 · R564');

    act(() => {
      servesListEl.scrollTop = 10_752 * 24;
      servesListEl.dispatch('scroll', { bubbles: false });
    });
    expect(servesCheckboxes().length).toBeLessThanOrEqual(24);
    expect(servesListEl.textContent).toContain('R564-42 · R564');
    expect(servesListEl.textContent).not.toContain('R004-01 · R004');
  });

  it('supports cross-row filter escape hatch, cross-row check/uncheck pinning, Use adjacent racks reset, and Rack label validation', async () => {
    const gpuTray = device({
      id: 'gpu-1u-lc',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 6_200, maxW: 7_400 },
    });
    const cduDev = device({
      id: 'cdu-110',
      category: 'cdu',
      cooling: { capacityKw: 110, pumpW: 500 },
    });
    const itFrame = rackFrame({ id: 'net-48', units: 48 });
    const cduFrame = rackFrame({ id: 'cdu-sidecar', kind: 'cdu', units: 48 });
    const lib = library({ devices: [gpuTray, cduDev], racks: [itFrame, cduFrame] });

    const itDesign = rackDesign({
      id: 'it-rack',
      name: 'Compute Rack',
      templateId: itFrame.id,
      abbr: 'GPU',
      placements: [newPlacement('gpu-1', gpuTray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const cduDesign = rackDesign({
      id: 'cdu-rack',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu-1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designList = [itDesign, cduDesign];
    const designMap = new Map(designList.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => designMap.get(id);

    const row1 = { ...newRow('row-1', 'R01'), tileCount: 10 };
    const row2 = { ...newRow('row-2', 'R02'), tileCount: 30 };
    const r02Racks = Array.from({ length: 24 }, (_, idx) => ({
      id: `b-it-${idx + 1}`,
      rowId: 'row-2',
      startTile: idx,
      designId: 'it-rack',
      label: `R02-${String(idx + 1).padStart(2, '0')}`,
    }));
    const base: DcLayout = {
      ...withColo(newLayout('lay-1', 'Two-Row Hall'), {
        rows: [row1, row2],
        sequence: ['row-1', 'row-2'],
      }),
      assignments: [
        { id: 'a-it-1', rowId: 'row-1', startTile: 0, designId: 'it-rack', label: 'R01-01' },
        { id: 'a-cdu-1', rowId: 'row-1', startTile: 1, designId: 'cdu-rack', label: 'R01-02' },
        { id: 'a-it-2', rowId: 'row-1', startTile: 2, designId: 'it-rack', label: 'R01-03' },
        ...r02Racks,
      ],
    };

    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function InspectorHarness() {
          const layout = useAppStore((s) => s.project.layouts.find((l) => l.id === base.id))!;
          const editor = useLayoutEditor(lib, designs, layout);
          return (
            <LayoutInspector
              lib={lib}
              designs={designs}
              layout={layout}
              editor={editor}
              selection={{ kind: 'assignment', ids: ['a-cdu-1'] }}
              onSelect={() => {}}
            />
          );
        }
        return <InspectorHarness />;
      },
      { project: project({ devices: [gpuTray, cduDev], racks: [itFrame, cduFrame], rackDesigns: designList, layouts: [base] }) },
    );

    const currentLayout = () => getState().project.layouts[0]!;
    const servesList = () => container.queryAll((el) => el.tagName === 'DIV' && el.classList.contains('serves-list'))[0]!;
    const visibleLabels = () => servesList().queryAll((el) => el.tagName === 'LABEL').map((l) => l.textContent.trim());

    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01']);
    expect(container.textContent).toContain('Default: the adjacent IT racks in this row.');

    const filterInput = container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Filter IT racks')[0]!;
    expect(filterInput).toBeDefined();
    setInputValue(filterInput, 'R02-02');
    expect(servesList().textContent).toContain('No matches in R01.');
    const showAllMatchesBtn = servesList().queryAll((el) => el.tagName === 'BUTTON')[0]!;
    expect(showAllMatchesBtn.textContent).toBe('Show 1 in all rows');

    click(showAllMatchesBtn);
    expect(visibleLabels()).toEqual(['R02-02 · R02']);

    const r02Checkbox = servesList().queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
    setCheckbox(r02Checkbox, true);
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.serves).toEqual(['a-it-1', 'a-it-2', 'b-it-2']);

    setInputValue(filterInput, '');
    const rowScopeBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('R01 ('))[0]!;
    click(rowScopeBtn);
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01', 'R02-02 · R02']);

    const r02InRowCheckbox = servesList().queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[2]!;
    setCheckbox(r02InRowCheckbox, false);
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.serves).toEqual(['a-it-1', 'a-it-2']);
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01', 'R02-02 · R02']);

    const useAdjBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Use adjacent racks')[0]!;
    click(useAdjBtn);
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.serves).toBeUndefined();
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01']);

    const labelInput = container.queryAll((el) => el.tagName === 'INPUT' && el.value === 'R01-02')[0]!;
    expect(labelInput).toBeDefined();
    act(() => {
      labelInput.focus();
    });
    setInputValue(labelInput, 'R02-01');
    expect(container.textContent).toContain('Rack label "R02-01" is already used');
    setInputValue(labelInput, '   ');
    expect(container.textContent).toContain('Rack label cannot be empty');
    setInputValue(labelInput, 'CDU-NORTH-01');
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.label).toBe('CDU-NORTH-01');
  });
});

function selectedOptionLabel(sel: FakeElement): string {
  const opt = sel.options.find((o) => o.selected) ?? sel.options[0];
  return opt?.textContent.trim() ?? '';
}

function labelCaption(lbl: FakeElement): string {
  return (lbl.querySelector('span')?.textContent ?? lbl.firstChild?.textContent ?? '').trim();
}

describe('LayoutInspector facility catalog item selector', () => {
  const cduSidecar = device({
    id: 'cdu-sidecar-110kw',
    name: '110kW CDU Sidecar',
    category: 'cdu',
    cooling: { capacityKw: 110, pumpW: 500 },
  });
  const inRowChiller = device({
    id: 'chiller-in-row',
    name: 'In-Row Chiller',
    category: 'chiller',
    cooling: { capacityKw: 80, pumpW: 300 },
  });
  const floorPdu = device({
    id: 'dc-pdu-floor',
    name: 'DC Floor PDU',
    category: 'dc-pdu',
    power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
  });
  const ratedFloorPdu = device({
    id: 'dc-pdu-floor-500kw',
    name: 'DC Floor PDU 500kW',
    category: 'dc-pdu',
    power: { typicalW: 0, maxW: 0, capacityW: 500_000 },
  });

  it('clears Cooling item to (none) on single selection and shows mixed on multi-selection until cleared or unified', async () => {
    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function FloorPlanHarness() {
      const proj = useAppStore((s) => s.project);
      const lib = new Library(BUILTIN_CATALOG, proj);
      const layout = proj.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const derived = buildLayoutDerived(lib, () => undefined, layout);
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>();
      setSelExternal = setSel;
      return (
        <div>
          <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutCanvas
            lib={lib}
            designs={() => undefined}
            layout={layout}
            derived={derived}
            coloId={coloId}
            editor={editor}
            selection={sel}
            onSelect={setSel}
          />
          <LayoutInspector
            lib={lib}
            designs={() => undefined}
            layout={layout}
            derived={derived}
            coloId={coloId}
            editor={editor}
            selection={sel}
            onSelect={setSel}
          />
        </div>
      );
    }

    const layoutInit = newLayout('dc-1', 'New DC layout');
    const { container, getState } = await renderModule(<FloorPlanHarness />, {
      project: project({ devices: [cduSidecar, inRowChiller], layouts: [layoutInit] }),
    });

    const coolingSelect = () => {
      const sel = findByLabel(container, 'Cooling item', 'select', { exact: true });
      expect(sel, 'Cooling item select').toBeDefined();
      return sel!;
    };
    const powerLabelCaption = () => {
      const lbl = container.queryAll((el) => el.tagName === 'LABEL' && labelCaption(el).startsWith('Max power kW'))[0];
      expect(lbl).toBeDefined();
      return labelCaption(lbl!);
    };
    const addCoolingViaToolbar = () => {
      const addTrigger = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
      click(addTrigger);
      const coolingItem = container.queryAll(
        (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '').startsWith('Cooling'),
      )[0]!;
      click(coolingItem);
    };
    const currentLayout = () => getState().project.layouts[0]!;
    const currentBomItems = () => {
      const lib = new Library(BUILTIN_CATALOG, getState().project);
      return buildDcBomGroups(lib, () => undefined, currentLayout()).dc.facilities.map((l) => l.item);
    };

    addCoolingViaToolbar();
    const crah1Id = currentLayout().colos[0]!.facilities[0]!.id;
    expect(selectedOptionLabel(coolingSelect())).toBe('(none)');
    expect(selectOptionsOf(coolingSelect())).not.toContain('mixed');
    expect(powerLabelCaption()).toBe('Max power kW');
    expect(currentBomItems()).toEqual([]);

    setSelectValue(coolingSelect(), cduSidecar.id);
    expect(currentLayout().colos[0]!.facilities[0]!.deviceId).toBe(cduSidecar.id);
    expect(selectedOptionLabel(coolingSelect())).toBe(cduSidecar.name);
    expect(powerLabelCaption()).toBe('Max power kW (item: 110)');
    expect(currentBomItems()).toEqual([cduSidecar.name]);

    setSelectValue(coolingSelect(), '');
    expect(currentLayout().colos[0]!.facilities[0]!.deviceId).toBeUndefined();
    expect(selectedOptionLabel(coolingSelect())).toBe('(none)');
    expect(powerLabelCaption()).toBe('Max power kW');
    expect(currentBomItems()).toEqual([]);

    setSelectValue(coolingSelect(), cduSidecar.id);
    addCoolingViaToolbar();
    const crah2Id = currentLayout().colos[0]!.facilities[1]!.id;
    expect(currentLayout().colos[0]!.facilities[1]!.deviceId).toBeUndefined();

    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah1Id, crah2Id] });
    });
    expect(container.textContent).toContain('2 facilities — changes apply to all');
    expect(selectedOptionLabel(coolingSelect())).toBe('mixed');
    expect(currentBomItems()).toEqual([cduSidecar.name]);

    const pastBeforeBatchClear = getState().past.length;
    setSelectValue(coolingSelect(), '');
    expect(getState().past).toHaveLength(pastBeforeBatchClear + 1);
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([undefined, undefined]);
    expect(selectedOptionLabel(coolingSelect())).toBe('(none)');
    expect(selectOptionsOf(coolingSelect())).not.toContain('mixed');
    expect(currentBomItems()).toEqual([]);

    const undoBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Undo')[0]!;
    click(undoBtn);
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([cduSidecar.id, undefined]);
    expect(selectedOptionLabel(coolingSelect())).toBe('mixed');
    expect(currentBomItems()).toEqual([cduSidecar.name]);

    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah2Id] });
    });
    setSelectValue(coolingSelect(), inRowChiller.id);
    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah1Id, crah2Id] });
    });
    expect(selectedOptionLabel(coolingSelect())).toBe('mixed');

    setSelectValue(coolingSelect(), cduSidecar.id);
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([cduSidecar.id, cduSidecar.id]);
    expect(selectedOptionLabel(coolingSelect())).toBe(cduSidecar.name);
    expect(selectOptionsOf(coolingSelect())).not.toContain('mixed');

    setSelectValue(coolingSelect(), '');
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([undefined, undefined]);
    expect(selectedOptionLabel(coolingSelect())).toBe('(none)');
  });

  it('clears DC PDU item to (none) on single selection and shows mixed across assigned and unassigned PDUs', async () => {
    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function PduHarness() {
      const proj = useAppStore((s) => s.project);
      const lib = new Library(BUILTIN_CATALOG, proj);
      const layout = proj.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const derived = buildLayoutDerived(lib, () => undefined, layout);
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
      setSelExternal = setSel;
      return (
        <LayoutInspector
          lib={lib}
          designs={() => undefined}
          layout={layout}
          derived={derived}
          coloId={coloId}
          editor={editor}
          selection={sel}
          onSelect={setSel}
        />
      );
    }

    const pdu1 = { ...newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1'), deviceId: ratedFloorPdu.id };
    const pdu2 = newFacility('pdu-2', 'pdu', 1600, 0, 'PDU 2');
    const layoutInit = withColo(newLayout('dc-pdu-test', 'PDU Test'), { facilities: [pdu1, pdu2] });
    const { container, getState } = await renderModule(<PduHarness />, {
      project: project({ devices: [floorPdu, ratedFloorPdu], layouts: [layoutInit] }),
    });

    const pduSelect = () => {
      const sel = findByLabel(container, 'DC PDU item', 'select', { exact: true });
      expect(sel, 'DC PDU item select').toBeDefined();
      return sel!;
    };
    const currentBomItems = () => {
      const lib = new Library(BUILTIN_CATALOG, getState().project);
      return buildDcBomGroups(lib, () => undefined, getState().project.layouts[0]!).dc.facilities.map((l) => l.item);
    };

    expect(selectedOptionLabel(pduSelect())).toBe(ratedFloorPdu.name);
    expect(container.textContent).toContain('Max power kW (item: 500)');
    expect(currentBomItems()).toEqual([ratedFloorPdu.name]);

    setSelectValue(pduSelect(), '');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.deviceId).toBeUndefined();
    expect(selectedOptionLabel(pduSelect())).toBe('(none)');
    expect(container.textContent).not.toContain('(item: 500)');
    expect(currentBomItems()).toEqual([]);

    setSelectValue(pduSelect(), floorPdu.id);
    expect(currentBomItems()).toEqual([floorPdu.name]);
    act(() => {
      setSelExternal({ kind: 'facility', ids: ['pdu-1', 'pdu-2'] });
    });
    expect(selectedOptionLabel(pduSelect())).toBe('mixed');

    setSelectValue(pduSelect(), '');
    expect(getState().project.layouts[0]!.colos[0]!.facilities.map((f) => f.deviceId)).toEqual([undefined, undefined]);
    expect(selectedOptionLabel(pduSelect())).toBe('(none)');
    expect(currentBomItems()).toEqual([]);
  });

  it('shows missing device ids and unknown-device warnings across single, mixed-device, and mixed-kind selections', () => {
    const pdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'missing-pdu' };
    const cooling = { ...newFacility('cooling', 'cooling', 1600, 200, 'CRAH 1'), deviceId: 'missing-chiller' };
    const layout: DcLayout = withColo(newLayout('dc-layout', 'New DC layout'), { facilities: [pdu, cooling] });
    const lib = library();
    const designs = () => undefined;
    const derived = buildLayoutDerived(lib, designs, layout);

    const pduHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layout}
        derived={derived}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu'] }}
        onSelect={() => {}}
      />,
    );
    expect(pduHtml).toContain('missing-pdu (not in Devices)');
    expect(pduHtml).toContain('PDU 1: unknown device &quot;missing-pdu&quot;');
    expect(pduHtml).toContain('CRAH 1: unknown device &quot;missing-chiller&quot;');

    const layoutWithSecondPdu: DcLayout = withColo(layout, {
      facilities: [...layout.colos[0]!.facilities, newFacility('pdu-2', 'pdu', 200, 1400, 'PDU 2')],
    });
    const mixedPduHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layoutWithSecondPdu}
        derived={buildLayoutDerived(lib, designs, layoutWithSecondPdu)}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu', 'pdu-2'] }}
        onSelect={() => {}}
      />,
    );
    expect(mixedPduHtml).toContain('>mixed</option>');
    expect(mixedPduHtml).toContain('PDU 1: unknown device &quot;missing-pdu&quot;');

    const mixedKindHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layout}
        derived={derived}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu', 'cooling'] }}
        onSelect={() => {}}
      />,
    );
    expect(mixedKindHtml).toContain('⚠ PDU 1: unknown device &quot;missing-pdu&quot;');
    expect(mixedKindHtml).toContain('⚠ CRAH 1: unknown device &quot;missing-chiller&quot;');
  });
});
