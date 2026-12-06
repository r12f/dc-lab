import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../app/app';
import { BUILTIN_CATALOG } from '../catalog';
import { newPlacement } from '../domain/design/placement';
import { useMaximize } from '../state/maximize';
import { useTraces } from '../state/traces';
import { device, portGroup, project, rackDesign } from '../test/builders';
import type { FakeDocument, FakeElement } from '../test/dom';
import { cleanup, clickButton, renderModule } from '../test/ui';

afterEach(() => {
  cleanup();
  useMaximize.getState().setMaximized(false);
  useTraces.getState().clear();
});

function visibleUndoButton(root: FakeElement): FakeElement | undefined {
  return root.queryAll(
    (el) =>
      el.tagName === 'BUTTON' &&
      !el.closest('[hidden]') &&
      el.textContent.trim() === 'Undo' &&
      el.getAttribute('title') === 'Undo (Ctrl+Z)',
  )[0];
}

function clickVisibleButton(root: FakeElement, pred: (el: FakeElement) => boolean, description: string): void {
  clickButton(root, (el) => !el.closest('[hidden]') && pred(el), description);
}

function dispatchKey(
  doc: FakeDocument,
  key: string,
  mods: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
  target?: FakeElement,
) {
  const node = target ?? doc.activeElement ?? doc.body;
  return node.dispatch('keydown', { bubbles: true, cancelable: true, key, ...mods });
}

describe('global undo/redo shortcuts and visible Undo controls across modules', () => {
  it('undoes and redoes deleting a placed device and its cable in Rack Designer via keyboard shortcuts and Undo button', async () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const design = rackDesign({
      id: 't0-rack',
      name: 'Leaf Rack',
      templateId: 'network-48ru-600',
      abbr: 'LF',
      placements: [
        newPlacement('p1', sw.id, 'LF-1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('p2', sw.id, 'LF-2', { kind: 'rack', position: 20, face: 'front' }),
      ],
      cables: [
        { id: 'c1', from: [{ placementId: 'p1', portRef: 'osfp/1' }], to: [{ placementId: 'p2', portRef: 'osfp/1' }], route: 'left', mediaId: 'dac-800g', quantity: 1 },
      ],
    });

    const view = await renderModule(<App />, {
      project: project({ devices: [sw], rackDesigns: [design] }),
      tab: 'designer',
      selected: { designer: design.id },
    });
    view.getState().bindFile(undefined, view.getState().project, undefined, undefined);

    expect(visibleUndoButton(view.container)?.disabled).toBe(true);

    const lf2Text = view.container.queryAll((el) => el.tagName === 'text' && el.textContent.includes('LF-2'))[0]!;
    act(() => {
      lf2Text.parentElement!.dispatch('pointerdown', { bubbles: true });
    });
    act(() => {
      dispatchKey(view.doc, 'Delete');
    });
    expect(view.getState().project.rackDesigns[0]!.placements).toHaveLength(1);
    expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(0);
    expect(visibleUndoButton(view.container)!.disabled).toBe(false);

    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }).defaultPrevented).toBe(true);
    });
    expect(view.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['LF-1', 'LF-2']);
    expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
    expect(view.getState().project).toBe(view.getState().savedProject);
    expect(visibleUndoButton(view.container)!.disabled).toBe(true);

    act(() => {
      expect(dispatchKey(view.doc, 'Z', { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    });
    expect(view.getState().project.rackDesigns[0]!.placements).toHaveLength(1);

    act(() => {
      visibleUndoButton(view.container)!.click();
    });
    expect(view.getState().project.rackDesigns[0]!.placements).toHaveLength(2);

    act(() => {
      dispatchKey(view.doc, 'y', { ctrlKey: true });
    });
    expect(view.getState().project.rackDesigns[0]!.placements).toHaveLength(1);

    act(() => {
      dispatchKey(view.doc, 'z', { metaKey: true });
    });
    expect(view.getState().project.rackDesigns[0]!.placements).toHaveLength(2);
    expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
  });

  it('supports keyboard and visible Undo in Optics & Cables, Devices, Racks, Topo Builder, and EmptyCanvas', async () => {
    const dev = device({ id: 'dev-1', name: 'Test Switch' });
    const view = await renderModule(<App />, {
      project: project({ devices: [dev] }),
      tab: 'devices',
    });
    view.getState().bindFile(undefined, view.getState().project, undefined, undefined);

    const optic = BUILTIN_CATALOG.optics.find((o) => o.name === '25G SFP28 LR') ?? BUILTIN_CATALOG.optics[0]!;
    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Optics & Cables', 'Optics & Cables tab');
    act(() => {
      view.getState().select('optics', `optic:${optic.id}`);
    });
    expect(visibleUndoButton(view.container)?.disabled).toBe(true);

    clickVisibleButton(
      view.container,
      (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
      'Duplicate optic',
    );
    expect(view.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(true);
    expect(visibleUndoButton(view.container)?.disabled).toBe(false);

    act(() => {
      dispatchKey(view.doc, 'z', { ctrlKey: true });
    });
    expect(view.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(false);
    act(() => {
      dispatchKey(view.doc, 'Z', { ctrlKey: true, shiftKey: true });
    });
    expect(view.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(true);
    act(() => {
      visibleUndoButton(view.container)!.click();
    });
    expect(view.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(false);

    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Devices', 'Devices tab');
    act(() => {
      view.getState().select('devices', dev.id);
    });
    expect(visibleUndoButton(view.container)?.disabled).toBe(true);
    clickVisibleButton(
      view.container,
      (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
      'Duplicate device',
    );
    expect(view.getState().project.devices).toHaveLength(2);
    act(() => {
      dispatchKey(view.doc, 'z', { ctrlKey: true });
    });
    expect(view.getState().project.devices.map((d) => d.id)).toEqual([dev.id]);
    expect(visibleUndoButton(view.container)).toBeUndefined();

    const rack = BUILTIN_CATALOG.racks[0]!;
    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Racks', 'Racks tab');
    act(() => {
      view.getState().select('racks', rack.id);
    });
    expect(visibleUndoButton(view.container)?.disabled).toBe(true);
    clickVisibleButton(
      view.container,
      (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
      'Duplicate rack template',
    );
    expect(view.getState().project.racks).toHaveLength(1);
    act(() => {
      dispatchKey(view.doc, 'z', { ctrlKey: true });
    });
    expect(view.getState().project.racks).toHaveLength(0);

    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    clickVisibleButton(view.container, (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New', '+ New topology');
    expect(view.getState().project.topologies).toHaveLength(1);
    clickVisibleButton(
      view.container,
      (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('delete'),
      'Delete topology',
    );
    expect(view.getState().project.topologies).toHaveLength(0);
    expect(view.container.textContent).toContain('Select or create a topology.');
    const emptyUndo = visibleUndoButton(view.container);
    expect(emptyUndo).toBeDefined();
    act(() => {
      emptyUndo!.click();
    });
    expect(view.getState().project.topologies).toHaveLength(1);
  });

  it('runs one undo/redo step per keystroke in DC Layout and ignores text inputs, YAML textarea, and open modal dialogs', async () => {
    const view = await renderModule(<App />, { project: project(), tab: 'devices' });
    view.getState().bindFile(undefined, view.getState().project, undefined, undefined);

    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    clickVisibleButton(view.container, (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New', '+ New layout');
    clickVisibleButton(view.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C02');
    clickVisibleButton(view.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C03');
    expect(view.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

    act(() => {
      dispatchKey(view.doc, 'z', { ctrlKey: true });
    });
    expect(view.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
    act(() => {
      dispatchKey(view.doc, 'y', { ctrlKey: true });
    });
    expect(view.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

    const projectNameInput = view.container.queryAll((el) => el.classList.contains('project-name'))[0]!;
    projectNameInput.focus();
    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }, projectNameInput).defaultPrevented).toBe(false);
    });
    expect(view.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
    projectNameInput.blur();

    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    clickVisibleButton(view.container, (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New', '+ New topology');
    const yamlArea = view.container.queryAll((el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)')[0]!;
    const pastBefore = view.getState().past.length;
    yamlArea.focus();
    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }, yamlArea).defaultPrevented).toBe(false);
    });
    expect(view.getState().past.length).toBe(pastBefore);
    yamlArea.blur();

    clickVisibleButton(view.container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    expect(view.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(1);
    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }).defaultPrevented).toBe(false);
    });
    expect(view.getState().past.length).toBe(pastBefore);

    act(() => {
      dispatchKey(view.doc, 'Escape');
    });
    expect(view.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(0);

    const themeSelect = view.container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    themeSelect.focus();
    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }, themeSelect).defaultPrevented).toBe(true);
    });
    expect(view.getState().past.length).toBe(pastBefore - 1);
    themeSelect.blur();

    const editableDiv = view.doc.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    view.container.appendChild(editableDiv);
    editableDiv.focus();
    act(() => {
      expect(dispatchKey(view.doc, 'z', { ctrlKey: true }, editableDiv).defaultPrevented).toBe(false);
    });
    editableDiv.blur();

    const checkbox = view.doc.createElement('input');
    checkbox.setAttribute('type', 'checkbox');
    view.container.appendChild(checkbox);
    checkbox.focus();
    act(() => {
      expect(dispatchKey(view.doc, 'y', { ctrlKey: true }, checkbox).defaultPrevented).toBe(true);
    });
    expect(view.getState().past.length).toBe(pastBefore);
    checkbox.blur();
  });
});
