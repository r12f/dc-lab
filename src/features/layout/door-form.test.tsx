import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { newLayout } from '../../domain/layout/factory';
import type { DcLayout } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, clickButton, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { LayoutCanvas } from './layout-canvas';
import { LayoutInspector } from './layout-inspector';
import { LayoutToolbar } from './layout-toolbar';
import type { LayoutSelection } from './selection';
import { useLayoutEditor } from './use-layout-editor';
import { useLayoutShortcuts } from './use-layout-shortcuts';

function commitInput(input: FakeElement, next: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, next);
  act(() => {
    input.blur();
  });
}

function commitSelect(select: FakeElement, next: string): void {
  act(() => {
    select.focus();
  });
  setSelectValue(select, next);
  act(() => {
    select.blur();
  });
}

function findLastControlByLabel(host: FakeElement, tag: 'INPUT' | 'SELECT', labelText: string, exact = true): FakeElement {
  const labels = host.queryAll((el) => {
    if (el.tagName !== 'LABEL') return false;
    const caption = (el.querySelector('span')?.textContent ?? el.firstChild?.textContent ?? '').trim();
    return exact ? caption === labelText : caption.startsWith(labelText);
  });
  const matched = labels
    .map((lbl) => lbl.queryAll((el) => el.tagName === tag)[0])
    .filter((el): el is FakeElement => el !== undefined);
  const ctrl = matched.at(-1);
  if (!ctrl) throw new Error(`Missing <${tag}> for label "${labelText}"`);
  return ctrl;
}

describe('DoorForm, toolbar/inspector duplication, and single-step Undo', () => {
  it('preserves Kind, Opens, Wall, Width mm, and sequential custom Name across Toolbar Duplicate, Inspector Duplicate, Ctrl+D, and Delete + Add Door', async () => {
    const initLayout = newLayout('dc-1', 'New DC layout');
    let selectExternal!: (sel: LayoutSelection | undefined) => void;

    const { doc, container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const coloId = layout.colos[0]!.id;
          const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
          const [sel, setSel] = useState<LayoutSelection | undefined>(undefined);
          selectExternal = setSel;
          useLayoutShortcuts(editor, sel, setSel, true);
          return (
            <div>
              <div className="toolbar-host">
                <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
              </div>
              <div className="canvas-host">
                <LayoutCanvas
                  lib={lib}
                  designs={() => undefined}
                  layout={layout}
                  coloId={coloId}
                  editor={editor}
                  selection={sel}
                  onSelect={setSel}
                />
              </div>
              <div className="inspector-host">
                <LayoutInspector
                  lib={lib}
                  designs={() => undefined}
                  layout={layout}
                  coloId={coloId}
                  editor={editor}
                  selection={sel}
                  onSelect={setSel}
                />
              </div>
            </div>
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [initLayout] }) },
    );

    const toolbarHost = container.querySelector('.toolbar-host')!;
    const canvasHost = container.querySelector('.canvas-host')!;
    const inspectorHost = container.querySelector('.inspector-host')!;

    const clickAddDoor = () => {
      clickButton(toolbarHost, (el) => el.textContent.includes('+ Add'), '+ Add');
      clickButton(toolbarHost, (el) => el.firstChild?.textContent === 'Door', 'Door menu item');
    };

    const svgDoorTexts = () =>
      canvasHost
        .queryAll((el) => el.tagName.toLowerCase() === 'text')
        .map((el) => el.textContent.trim())
        .filter(Boolean);

    clickAddDoor();
    commitInput(findLastControlByLabel(inspectorHost, 'INPUT', 'Name'), 'Cargo Entry');
    commitSelect(findLastControlByLabel(inspectorHost, 'SELECT', 'Opens'), 'out');
    commitInput(findLastControlByLabel(inspectorHost, 'INPUT', 'Width mm'), '2400');

    expect(svgDoorTexts()).toContain('ENTRY · Cargo Entry');

    clickButton(toolbarHost, 'Duplicate');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 2');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Wall').value).toBe('south');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('12800');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Width mm').value).toBe('2400');
    expect(svgDoorTexts()).toEqual(expect.arrayContaining(['ENTRY · Cargo Entry', 'ENTRY · Cargo Entry 2']));

    clickButton(inspectorHost, 'Duplicate');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 3');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('16200');

    act(() => {
      doc.body.focus();
      doc.defaultView.dispatch('keydown', { key: 'd', ctrlKey: true });
    });
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 4');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findLastControlByLabel(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('17600');

    const curDoors = getState().project.layouts[0]!.colos[0]!.doors;
    act(() => {
      selectExternal({ kind: 'door', ids: [curDoors[0]!.id, curDoors[1]!.id, curDoors[2]!.id] });
    });
    clickButton(toolbarHost, 'Delete');

    clickAddDoor();
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Name').value).toBe('Door 2');

    const remainingCargo = getState().project.layouts[0]!.colos[0]!.doors.find((d) => d.name === 'Cargo Entry 4')!;
    act(() => {
      selectExternal({ kind: 'door', ids: [remainingCargo.id] });
    });
    clickButton(toolbarHost, 'Delete');
    expect(getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2']);

    clickAddDoor();
    expect(findLastControlByLabel(inspectorHost, 'INPUT', 'Name').value).toBe('Door 3');
    expect(getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);
    expect(svgDoorTexts().filter((t) => t.startsWith('Door '))).toEqual(['Door 2', 'Door 3']);
  });

  it('records one undo snapshot per single-door and multi-door inspector edit and reverts in one Undo', async () => {
    const layoutInit: DcLayout = newLayout('dc-1', 'New DC layout');
    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    const { doc, container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function FloorPlanHarness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const coloId = layout.colos[0]!.id;
          const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
          const [sel, setSel] = useState<LayoutSelection | undefined>();
          setSelExternal = setSel;
          useLayoutShortcuts(editor, sel, setSel, true);
          return (
            <div>
              <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
              <LayoutCanvas
                lib={lib}
                designs={() => undefined}
                layout={layout}
                coloId={coloId}
                editor={editor}
                selection={sel}
                onSelect={setSel}
              />
              <LayoutInspector
                lib={lib}
                designs={() => undefined}
                layout={layout}
                coloId={coloId}
                editor={editor}
                selection={sel}
                onSelect={setSel}
              />
            </div>
          );
        }
        return <FloorPlanHarness />;
      },
      { project: project({ layouts: [layoutInit] }) },
    );

    expect(getState().past).toHaveLength(0);

    const addDoorViaToolbar = () => {
      clickButton(container, (el) => el.textContent.includes('+ Add'), '+ Add');
      clickButton(container, (el) => el.firstChild?.textContent === 'Door', 'Door menu item');
    };

    const doorSvgTitles = (): string[] =>
      container
        .queryAll((el) => el.tagName.toLowerCase() === 'svg' && el.classList.contains('drawing'))[0]!
        .queryAll((el) => el.tagName.toLowerCase() === 'title')
        .map((el) => el.textContent);

    addDoorViaToolbar();
    expect(getState().past).toHaveLength(1);
    expect(getState().project.layouts[0]!.colos[0]!.doors).toMatchObject([
      { name: 'Entry', kind: 'entry', wall: 'south', offsetMm: 9400, widthMm: 1200 },
    ]);
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');

    commitSelect(findLastControlByLabel(container, 'SELECT', 'Wall'), 'north');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('north');
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('north');
    expect(doorSvgTitles()).toContain('Entry — north wall, 1200 mm, swings in');

    clickButton(container, 'Undo');
    expect(getState().past).toHaveLength(1);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('south');
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('north');
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('north');

    act(() => {
      doc.body.focus();
      doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('south');
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('south');

    commitSelect(findLastControlByLabel(container, 'SELECT', 'Opens'), 'out');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.swing).toBe('out');
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.swing).toBeUndefined();
    expect(findLastControlByLabel(container, 'SELECT', 'Opens').value).toBe('in');

    commitSelect(findLastControlByLabel(container, 'SELECT', 'Kind'), 'exit');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.kind).toBe('exit');
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.kind).toBe('entry');

    commitInput(findLastControlByLabel(container, 'INPUT', 'Offset mm', false), '18000');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.offsetMm).toBe(18000);

    commitSelect(findLastControlByLabel(container, 'SELECT', 'Wall'), 'east');
    expect(getState().past).toHaveLength(3);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]).toMatchObject({
      wall: 'east',
      offsetMm: 14800,
    });
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]).toMatchObject({
      wall: 'south',
      offsetMm: 18000,
    });
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.offsetMm).toBe(9400);

    commitInput(findLastControlByLabel(container, 'INPUT', 'Width mm'), '1800');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.widthMm).toBe(1800);
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.widthMm).toBe(1200);

    commitInput(findLastControlByLabel(container, 'INPUT', 'Name'), 'Loading Bay');
    expect(getState().past).toHaveLength(2);
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.name).toBe('Loading Bay');
    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos[0]!.doors[0]!.name).toBe('Entry');

    addDoorViaToolbar();
    expect(getState().project.layouts[0]!.colos[0]!.doors).toHaveLength(2);
    const pastBeforeBatch = getState().past.length;

    act(() => {
      setSelExternal(undefined);
    });
    const doorsGroupBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Doors (2)')[0]!;
    click(doorsGroupBtn);

    commitSelect(findLastControlByLabel(container, 'SELECT', 'Wall'), 'north');
    expect(getState().past).toHaveLength(pastBeforeBatch + 1);
    expect(getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.wall)).toEqual(['north', 'north']);
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('north');
    expect(doorSvgTitles()).toContain('Entry — north wall, 1200 mm, swings in');
    expect(doorSvgTitles()).toContain('Door 2 — north wall, 1200 mm, swings in');

    clickButton(container, 'Undo');
    expect(getState().past).toHaveLength(pastBeforeBatch);
    expect(getState().project.layouts[0]!.colos[0]!.doors).toMatchObject([
      { name: 'Entry', wall: 'south', offsetMm: 9400 },
      { name: 'Door 2', wall: 'south', offsetMm: 11600 },
    ]);
    expect(findLastControlByLabel(container, 'SELECT', 'Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');
    expect(doorSvgTitles()).toContain('Door 2 — south wall, 1200 mm, swings in');

    commitInput(findLastControlByLabel(container, 'INPUT', 'Width mm'), '1600');
    expect(getState().past).toHaveLength(pastBeforeBatch + 1);
    expect(getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.widthMm)).toEqual([1600, 1600]);
    clickButton(container, 'Undo');
    expect(getState().past).toHaveLength(pastBeforeBatch);
    expect(getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.widthMm)).toEqual([1200, 1200]);
  });
});
