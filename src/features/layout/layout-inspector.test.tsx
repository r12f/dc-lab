import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { buildLayoutDerived } from '../../domain/layout/derived';
import { newFacility, newLayout, withColo } from '../../domain/layout/factory';
import { buildDcBomGroups } from '../../domain/layout/metrics';
import type { DcLayout } from '../../domain/layout/types';
import { Library } from '../../domain/library/library';
import { useAppStore } from '../../state/store';
import { device, library, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, findByLabel, renderModule, selectOptionsOf, setSelectValue } from '../../test/ui';
import { LayoutCanvas } from './layout-canvas';
import { LayoutInspector } from './layout-inspector';
import { LayoutToolbar } from './layout-toolbar';
import type { LayoutSelection } from './selection';
import { useLayoutEditor, type LayoutEditor } from './use-layout-editor';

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
