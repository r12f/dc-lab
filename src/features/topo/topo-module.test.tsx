import { act } from 'react';
import { describe, expect, it, afterEach, vi } from 'vitest';
import type { ItemVariant } from '../../domain/items/types';
import { serializeProject } from '../../domain/project/serializer';
import { estimateTopoBom, linkPickKey, setTopologyBom, unifiedTopoBomToCsv } from '../../domain/topo/bom';
import { addGroup, addLink, newGroupName, setDcField, setGroupField } from '../../domain/topo/edit';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import {
  parseVirtual,
  setTopologyName,
  setTopologyView,
  topologyBom,
  topologyName,
  topologyView,
  type Topology,
} from '../../domain/topo/virtual';
import { device, library, portGroup, project, rackDesign } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { click, clickButton, findButtonByText, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { TopoModule, BOM_HEIGHT_DEFAULT, BOM_HEIGHT_MAX, BOM_HEIGHT_MIN, CODE_WIDTH_DEFAULT, CODE_WIDTH_MAX, CODE_WIDTH_MIN, TopoDiagramPane, applyGeneratedLayoutToStore, clampBomHeight, clampCodeWidth } from './topo-module';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import { formatPower } from '../../domain/units';
import { renderToStaticMarkup } from 'react-dom/server';
import { newPlacement } from '../../domain/design/placement';
import * as bomMod from '../../domain/topo/bom';
import * as diagramMod from '../../domain/topo/diagram';
import * as hardwareMod from '../../domain/topo/hardware';
import * as yamlMod from '../../domain/topo/yaml';
import { buildGeneratedLayoutCommit } from './generate-layout-dialog';

const COMMENTED_BASE_YAML = [
  '# File header comment',
  'schema: dc-lab/topology@1 # schema comment',
  'name: Production Fabric # display name comment',
  '',
  '# Virtual tiers',
  'device_set_groups:',
  '  server:',
  '    role: server',
  '    count: 4',
  '    device_type: srv-800g',
  '    id_format: "{dc.id}-{topology.id}-{group.id}-{device.index:2}"',
  '    ports:',
  '      nic: { ports: "be{1-2}{a-b}", optic: osfp-800g-2xdr4 }',
  '  t0:',
  '    role: tor',
  '    count: 2',
  '    device_type: sw-800g',
  '    ports:',
  '      down: { ports: "osfp{1-4}{a-b}", optic: osfp-800g-2xdr4-ihs }',
  '',
  'topo:',
  '  - name: server-t0 # keep inline link comment',
  '    from: { group: server, ports: nic }',
  '    to:   { group: t0, ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '    cable: mpo12-smf',
  '',
].join('\n');

function boxMarkup(el: FakeElement): string {
  const parts = [el.textContent];
  for (const child of el.queryAll(() => true)) {
    const html = (child as unknown as { innerHTML?: string }).innerHTML;
    if (typeof html === 'string') parts.push(html);
  }
  return parts.join('');
}

function dragDeltaForSvg(container: FakeElement, dx: number, dy: number): { dx: number; dy: number } {
  const svg = container.querySelector('svg.drawing')!;
  const scale = svg.getScreenCTM()?.a ?? 1;
  return { dx: Math.round(dx / scale), dy: Math.round(dy / scale) };
}

function findGroupBoxG(container: FakeElement, groupName: string): FakeElement | undefined {
  const drawing = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0];
  if (!drawing) return undefined;
  return drawing.childNodes.find(
    (c): c is FakeElement =>
      c instanceof Object &&
      'tagName' in c &&
      (c as FakeElement).tagName === 'g' &&
      (c as FakeElement).childNodes.some(
        (t) => 'tagName' in t && (t as FakeElement).tagName === 'text' && t.textContent.startsWith(`${groupName} · `),
      ),
  );
}

describe('TopoModule source sync, deleted group cleanup, and validation gates', () => {
  it('syncs Topology name, single-drop view: writes, Reset box positions, BOM picks, and variant rename/delete', async () => {
    const srv = device({
      id: 'srv-800g',
      name: 'Server 4x800G',
      category: 'server',
      ports: [
        portGroup({
          id: 'be',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G', '4x200G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'be-2x400g', name: '2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
      ],
    });
    const sw = device({
      id: 'sw-800g',
      name: 'Switch 8x800G',
      category: 'switch',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 8,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G', '4x200G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const acmeSwitch: ItemVariant = {
      id: 'acme-sw-64',
      name: 'Acme 64x800G Switch',
      target: 'device',
      itemId: 'sw-800g',
      vendor: 'Acme',
      model: 'SW-64',
      specs: { typicalW: 1900, maxW: 2400 },
      properties: {},
    };

    const view = await renderModule(<TopoModule />, {
      project: project({
        name: 'Topo Complete Source Test',
        devices: [srv, sw],
        variants: [acmeSwitch],
        topologies: [{ id: 'fabric-1', source: COMMENTED_BASE_YAML }],
      }),
      tab: 'topo',
      selected: { topo: 'fabric-1' },
    });
    const { doc, container } = view;
    const { useAppStore } = await import('../../state/store');

    const nameInput = () =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Topology name')[0]!;
    const yamlEditor = () =>
      container.queryAll(
        (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
      )[0]!;

    expect(nameInput().value).toBe('Production Fabric');
    setInputValue(nameInput(), 'Renamed Fabric');
    let curTopo = view.getState().project.topologies[0]!;
    expect(Object.keys(curTopo).sort()).toEqual(['id', 'source']);
    expect(topologyName(curTopo.source)).toBe('Renamed Fabric');
    expect(curTopo.source).toContain('name: Renamed Fabric # display name comment');
    expect(container.textContent).toContain('Renamed Fabric — virtual topology');

    const yamlEdited = curTopo.source.replace('name: Renamed Fabric', 'name: Edited In YAML');
    setInputValue(yamlEditor(), yamlEdited);
    expect(nameInput().value).toBe('Edited In YAML');
    expect(container.textContent).toContain('Edited In YAML — virtual topology');

    const findDragRect = (boxG: FakeElement): FakeElement =>
      boxG.queryAll((el) => el.tagName === 'rect' && el.textContent.includes('Drag to move'))[0]!;

    let sourceWrites = 0;
    let prevSrc = view.getState().project.topologies[0]!.source;
    const unsub = useAppStore.subscribe((st) => {
      const nextSrc = st.project.topologies[0]?.source;
      if (nextSrc !== prevSrc) {
        sourceWrites += 1;
        prevSrc = nextSrc ?? '';
      }
    });

    const expectedDrag = dragDeltaForSvg(container, 120, 70);
    const pastBeforeDrag = view.getState().past.length;
    const serverDragRect = findDragRect(findGroupBoxG(container, 'server')!);
    act(() => {
      serverDragRect.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 100 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 140, clientY: 120 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 180, clientY: 150 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 220, clientY: 170 });
    });
    expect(sourceWrites).toBe(0);
    expect(view.getState().past.length).toBe(pastBeforeDrag);

    act(() => {
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 7, clientX: 220, clientY: 170 });
    });
    unsub();

    expect(sourceWrites).toBe(1);
    expect(view.getState().past.length).toBe(pastBeforeDrag + 1);
    curTopo = view.getState().project.topologies[0]!;
    expect(topologyView(curTopo.source)).toEqual({ offsets: { server: expectedDrag } });
    expect(curTopo.source).toContain('view:');
    expect(curTopo.source).toContain('# keep inline link comment');

    clickButton(container, (el) => el.textContent.includes('Groups ▾'), 'Groups menu');
    clickButton(container, 'Reset box positions');
    curTopo = view.getState().project.topologies[0]!;
    expect(topologyView(curTopo.source)).toBeUndefined();
    expect(curTopo.source).not.toContain('view:');

    const swSelect = container.queryAll(
      (el) => el.tagName === 'SELECT' && el.queryAll((o) => o.tagName === 'OPTION' && o.value === 'acme-sw-64').length > 0,
    )[0]!;
    setSelectValue(swSelect, 'acme-sw-64');
    curTopo = view.getState().project.topologies[0]!;
    expect(topologyBom(curTopo.source)).toEqual({ items: { 'sw-800g': 'acme-sw-64' } });
    expect(curTopo.source).toContain('bom:');
    expect(curTopo.source).toContain('# File header comment');

    act(() => {
      view.getState().renameItem('variants', 'acme-sw-64', 'acme-sw-64-v2');
    });
    curTopo = view.getState().project.topologies[0]!;
    expect(topologyBom(curTopo.source)).toEqual({ items: { 'sw-800g': 'acme-sw-64-v2' } });

    const lib = library(view.getState().project);
    const estimated = estimateTopoBom(lib, parseVirtual(curTopo.source, curTopo.id), topologyBom(curTopo.source) ?? {});
    expect(estimated.lines.find((l) => l.itemTypeId === 'sw-800g')?.unitW).toBe(1900);

    const swSelectAfterRename = container.queryAll(
      (el) =>
        el.tagName === 'SELECT' &&
        el.queryAll((o) => o.tagName === 'OPTION' && o.value === 'acme-sw-64-v2').length > 0,
    )[0]!;
    setSelectValue(swSelectAfterRename, '');
    curTopo = view.getState().project.topologies[0]!;
    expect(topologyBom(curTopo.source)).toBeUndefined();
    expect(curTopo.source).not.toContain('bom:');
  });

  it('clears Reset box positions, saved view JSON, and partition overrides when deleting a moved/collapsed group, and spawns recreated group expanded at default position', async () => {
    const view = await renderModule(<TopoModule />, {
      project: project({ topologies: [{ id: 'topology', source: SAMPLE_TOPOLOGY }] }),
      tab: 'topo',
      selected: { topo: 'topology' },
    });
    const { doc, container } = view;

    const toggleGroupsMenu = () => clickButton(container, 'Groups ▾');
    const addDeviceSetGroupViaToolbar = () => {
      clickButton(container, (el) => el.getAttribute('title') === 'Add a device set group or a link', '+ New');
      const addGroupItem = container.queryAll(
        (el) => el.getAttribute('role') === 'menuitem' && el.textContent.startsWith('Device set group'),
      )[0]!;
      expect(addGroupItem).toBeDefined();
      click(addGroupItem);
    };

    addDeviceSetGroupViaToolbar();
    const groupBoxInitial = findGroupBoxG(container, 'group')!;
    expect(groupBoxInitial).toBeDefined();
    expect(groupBoxInitial.getAttribute('transform')).toBe('translate(1131.5,933)');
    expect(groupBoxInitial.textContent).toContain('▾');
    expect(boxMarkup(groupBoxInitial)).toContain('device 1 of 1');

    clickButton(container, (el) => el.getAttribute('aria-label') === 'Add partition', 'Add partition');
    expect(findGroupBoxG(container, 'group')!.textContent).toContain('by part1 1 x 1');

    toggleGroupsMenu();
    const groupSplitSelect = container.queryAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Partition shown for group',
    )[0]!;
    expect(groupSplitSelect.value).toBe('part1');
    setSelectValue(groupSplitSelect, '');
    toggleGroupsMenu();
    expect(findGroupBoxG(container, 'group')!.textContent).toContain('by devices');

    const findCollapseToggle = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement =>
          'tagName' in c &&
          (c as FakeElement).tagName === 'g' &&
          (c.textContent.includes('Collapse') || c.textContent.includes('Expand')),
      )!;
    const findDragRect = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement =>
          'tagName' in c && (c as FakeElement).tagName === 'rect' && c.textContent.includes('Drag to move'),
      )!;

    click(findCollapseToggle(findGroupBoxG(container, 'group')!));
    expect(findGroupBoxG(container, 'group')!.textContent).toContain('▸');

    const expectedGroupDrag = dragDeltaForSvg(container, 224, 134);
    act(() => {
      findDragRect(findGroupBoxG(container, 'group')!).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 324, clientY: 234 });
      doc.defaultView.dispatch('pointerup', { button: 0, clientX: 324, clientY: 234 });
    });
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({
      collapsed: ['group'],
      offsets: { group: expectedGroupDrag },
    });

    toggleGroupsMenu();
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions')).toHaveLength(1);
    toggleGroupsMenu();

    clickButton(container, (el) => el.getAttribute('title') === 'Delete group group', 'Delete group');

    const afterDeleteTopo = view.getState().project.topologies[0]!;
    expect(topologyView(afterDeleteTopo.source)).toBeUndefined();
    expect('view' in afterDeleteTopo).toBe(false);
    expect(JSON.parse(serializeProject(view.getState().project)).topologies[0].view).toBeUndefined();

    toggleGroupsMenu();
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions')).toHaveLength(0);
    toggleGroupsMenu();

    act(() => {
      view.getState().undo();
    });
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({
      collapsed: ['group'],
      offsets: { group: expectedGroupDrag },
    });
    act(() => {
      view.getState().redo();
    });
    expect(topologyView(view.getState().project.topologies[0]!.source)).toBeUndefined();

    addDeviceSetGroupViaToolbar();
    const recreatedBox = findGroupBoxG(container, 'group')!;
    expect(recreatedBox.getAttribute('transform')).toBe('translate(1131.5,933)');
    expect(recreatedBox.textContent).toContain('▾');
    expect(boxMarkup(recreatedBox)).toContain('device 1 of 1');
    expect(topologyView(view.getState().project.topologies[0]!.source)).toBeUndefined();

    clickButton(container, (el) => el.getAttribute('aria-label') === 'Add partition', 'Add partition');
    expect(findGroupBoxG(container, 'group')!.textContent).toContain('by part1 1 x 1');

    toggleGroupsMenu();
    const recreatedSplitSelect = container.queryAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Partition shown for group',
    )[0]!;
    expect(recreatedSplitSelect.value).toBe('part1');
    setSelectValue(recreatedSplitSelect, '');
    toggleGroupsMenu();

    click(findCollapseToggle(findGroupBoxG(container, 'group')!));
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({ collapsed: ['group'] });

    const yamlTextarea = container.queryAll((el) => el.tagName === 'TEXTAREA')[0]!;
    setInputValue(yamlTextarea, setTopologyView(`${SAMPLE_TOPOLOGY}\n  broken_syntax`, { collapsed: ['group'] }));
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({ collapsed: ['group'] });

    setInputValue(yamlTextarea, setTopologyView(SAMPLE_TOPOLOGY, { collapsed: ['group'] }));
    expect(topologyView(view.getState().project.topologies[0]!.source)).toBeUndefined();

    toggleGroupsMenu();
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions')).toHaveLength(0);
    toggleGroupsMenu();

    addDeviceSetGroupViaToolbar();
    const afterYamlBox = findGroupBoxG(container, 'group')!;
    expect(afterYamlBox.getAttribute('transform')).toBe('translate(1131.5,933)');
    expect(afterYamlBox.textContent).toContain('▾');
  });

  it('surfaces missing map endpoint key problems and disables Generate Layout', async () => {
    const withNewLink = addLink(SAMPLE_TOPOLOGY, {
      name: 'link',
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      map: [
        { from: ['1', '2'], to: '1' },
        { from: ['3', '4'], to: '2' },
      ],
      cable: 'dac-800g',
    }).source;

    const view = await renderModule(<TopoModule />, {
      project: project({ topologies: [{ id: 'repro', source: withNewLink }] }),
      tab: 'topo',
      selected: { topo: 'repro' },
    });

    expect(view.container.textContent).toContain('link: map requires from.key and to.key');
    const genBtn = view.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Generate Layout')[0]!;
    expect(genBtn.disabled).toBe(true);
  });

  it('selects/toggles group headers and collapsed boxes at low zoom across 1-4px jitter without moving boxes, dirtying, or pushing undo', async () => {
    const view = await renderModule(<TopoModule />, {
      project: project({
        name: 'Fabric Topo',
        topologies: [{ id: 'topology', source: SAMPLE_TOPOLOGY }],
      }),
      tab: 'topo',
      selected: { topo: 'topology' },
    });
    const { doc, container, getState } = view;

    const savedSnapshot = getState().project;
    act(() => {
      getState().bindFile({ name: 'fabric-topo.dclab.json' }, savedSnapshot);
    });
    const baselinePastLen = getState().past.length;
    const isDirty = () => getState().project !== getState().savedProject;

    const zoomBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Reset zoom',
    )[0]!;
    expect(zoomBtn.textContent).toBe('39%');

    const findGroupBox = (groupName: string): FakeElement => {
      const drawing = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
      const hit = drawing.childNodes.find(
        (c): c is FakeElement =>
          c instanceof FakeElement &&
          c.tagName === 'g' &&
          c.childNodes.some(
            (t) => t instanceof FakeElement && t.tagName === 'text' && t.textContent.startsWith(`${groupName} · `),
          ),
      );
      expect(hit).toBeDefined();
      return hit!;
    };

    const findDragRect = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect' && c.textContent.includes('Drag to move'),
      )!;

    const findCollapseToggle = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement =>
          c instanceof FakeElement &&
          c.tagName === 'g' &&
          (c.textContent.includes('Collapse') || c.textContent.includes('Expand')),
      )!;

    const hasResetBoxPositionsInGroupsMenu = (): boolean => {
      const groupsBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Groups ▾')[0]!;
      click(groupsBtn);
      const present =
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions').length > 0;
      click(groupsBtn);
      return present;
    };

    const isInspectorShowingGroup = (groupName: string): boolean =>
      container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === `Delete group ${groupName}`,
      ).length === 1;

    const isInspectorShowingDcSpec = (): boolean =>
      container.queryAll((el) => el.tagName === 'H3' && el.textContent === 'DC spec').length === 1;

    const clickHeaderWithJitter = (
      groupName: string,
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      pointerId = 1,
    ) => {
      act(() => {
        const dragRect = findDragRect(findGroupBox(groupName));
        dragRect.dispatch('pointerdown', { button: 0, pointerId, clientX: x0, clientY: y0 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId, clientX: x1, clientY: y1 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId, clientX: x1, clientY: y1 });
        dragRect.dispatch('click', { bubbles: true, button: 0, clientX: x1, clientY: y1 });
      });
    };

    const t0InitialTransform = findGroupBox('t0').getAttribute('transform');
    expect(isDirty()).toBe(false);
    expect(isInspectorShowingDcSpec()).toBe(true);
    expect(hasResetBoxPositionsInGroupsMenu()).toBe(false);

    clickHeaderWithJitter('t0', 860, 303, 861, 303, 11);
    expect(isInspectorShowingGroup('t0')).toBe(true);
    expect(findGroupBox('t0').getAttribute('transform')).toBe(t0InitialTransform);
    expect(findGroupBox('t0').getAttribute('opacity')).toBe('1');
    expect(getState().project).toBe(savedSnapshot);
    expect(topologyView(getState().project.topologies[0]!.source)).toBeUndefined();
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);
    expect(hasResetBoxPositionsInGroupsMenu()).toBe(false);

    clickHeaderWithJitter('t0', 860, 303, 860, 304, 12);
    expect(isInspectorShowingGroup('t0')).toBe(false);
    expect(isInspectorShowingDcSpec()).toBe(true);
    expect(getState().project).toBe(savedSnapshot);

    clickHeaderWithJitter('t0', 860, 303, 864, 303, 13);
    expect(isInspectorShowingGroup('t0')).toBe(true);
    expect(findGroupBox('t0').getAttribute('transform')).toBe(t0InitialTransform);
    expect(isDirty()).toBe(false);

    click(findCollapseToggle(findGroupBox('t1')));
    expect(findGroupBox('t1').textContent).toContain('▸');
    expect(zoomBtn.textContent).toBe('39%');
    act(() => {
      const paperRect = container
        .queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!
        .childNodes.find((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect')!;
      paperRect.click();
    });
    expect(isInspectorShowingDcSpec()).toBe(true);

    const collapsedT1Saved = getState().project;
    expect(topologyView(collapsedT1Saved.topologies[0]!.source)).toEqual({ collapsed: ['t1'] });
    act(() => {
      getState().bindFile({ name: 'fabric-topo.dclab.json' }, collapsedT1Saved);
    });
    const collapsedT1PastLen = getState().past.length;
    const collapsedT1Transform = findGroupBox('t1').getAttribute('transform');

    clickHeaderWithJitter('t1', 880, 210, 881, 210, 14);
    expect(isInspectorShowingGroup('t1')).toBe(true);
    expect(findGroupBox('t1').getAttribute('transform')).toBe(collapsedT1Transform);
    expect(getState().project).toBe(collapsedT1Saved);
    expect(getState().past).toHaveLength(collapsedT1PastLen);

    clickHeaderWithJitter('t1', 880, 210, 884, 210, 15);
    expect(isInspectorShowingDcSpec()).toBe(true);
    expect(getState().project).toBe(collapsedT1Saved);

    click(findCollapseToggle(findGroupBox('t0')));
    expect(findGroupBox('t0').textContent).toContain('▸');
    while (zoomBtn.textContent !== '25%') {
      clickButton(container, (el) => el.getAttribute('aria-label') === 'Zoom out');
    }

    const collapsedSavedSnapshot = getState().project;
    expect(topologyView(collapsedSavedSnapshot.topologies[0]!.source)).toEqual({ collapsed: ['t1', 't0'] });
    act(() => {
      getState().bindFile({ name: 'fabric-topo.dclab.json' }, collapsedSavedSnapshot);
    });
    const collapsedPastLen = getState().past.length;
    const collapsedTransform = findGroupBox('t0').getAttribute('transform');

    clickHeaderWithJitter('t0', 880, 310, 881, 310, 16);
    expect(isInspectorShowingGroup('t0')).toBe(true);
    expect(getState().project).toBe(collapsedSavedSnapshot);
    expect(topologyView(JSON.parse(serializeProject(getState().project)).topologies[0].source)).toEqual({
      collapsed: ['t1', 't0'],
    });

    act(() => {
      const dragRect = findDragRect(findGroupBox('t0'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 17, clientX: 880, clientY: 310 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 17, clientX: 930, clientY: 310 });
    });
    expect(findGroupBox('t0').getAttribute('opacity')).toBe('0.85');
    expect(findGroupBox('t0').getAttribute('transform')).not.toBe(collapsedTransform);

    act(() => {
      const dragRect = findDragRect(findGroupBox('t0'));
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 17, clientX: 880, clientY: 310 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 17, clientX: 880, clientY: 310 });
      dragRect.dispatch('click', { bubbles: true, button: 0, clientX: 880, clientY: 310 });
    });
    expect(findGroupBox('t0').getAttribute('opacity')).toBe('1');
    expect(findGroupBox('t0').getAttribute('transform')).toBe(collapsedTransform);
    expect(isInspectorShowingGroup('t0')).toBe(true);
    expect(getState().project).toBe(collapsedSavedSnapshot);
    expect(getState().past).toHaveLength(collapsedPastLen);

    act(() => {
      const dragRect = findDragRect(findGroupBox('t0'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 18, clientX: 880, clientY: 310 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 18, clientX: 940, clientY: 340 });
    });
    expect(findGroupBox('t0').getAttribute('opacity')).toBe('0.85');
    act(() => {
      doc.defaultView.dispatch('pointercancel', { pointerId: 18 });
    });
    expect(findGroupBox('t0').getAttribute('opacity')).toBe('1');
    expect(getState().project).toBe(collapsedSavedSnapshot);

    act(() => {
      const dragRect = findDragRect(findGroupBox('t0'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 19, clientX: 880, clientY: 310 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 19, clientX: 930, clientY: 335 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 19, clientX: 930, clientY: 335 });
      dragRect.dispatch('click', { bubbles: true, button: 0, clientX: 930, clientY: 335 });
    });
    expect(isInspectorShowingGroup('t0')).toBe(true);
    expect(topologyView(getState().project.topologies[0]!.source)).toEqual({
      collapsed: ['t1', 't0'],
      offsets: { t0: { dx: 200, dy: 100 } },
    });
    expect(isDirty()).toBe(true);
    expect(getState().past).toHaveLength(collapsedPastLen + 1);

    act(() => {
      getState().undo();
    });
    expect(getState().project).toBe(collapsedSavedSnapshot);
    expect(isDirty()).toBe(false);

    act(() => {
      const dragRect = findDragRect(findGroupBox('t2'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 20, clientX: 500, clientY: 100 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 20, clientX: 500, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 20, clientX: 500, clientY: 40 });
    });
    expect(topologyView(getState().project.topologies[0]!.source)).toEqual({
      collapsed: ['t1', 't0'],
      offsets: { t2: { dx: 0, dy: -20 } },
    });
    const wallSavedSnapshot = getState().project;
    act(() => {
      getState().bindFile({ name: 'fabric-topo.dclab.json' }, wallSavedSnapshot);
    });
    const wallPastLen = getState().past.length;

    act(() => {
      const dragRect = findDragRect(findGroupBox('t2'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 21, clientX: 500, clientY: 100 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 21, clientX: 500, clientY: 30 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 21, clientX: 500, clientY: 30 });
    });
    expect(getState().project).toBe(wallSavedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(wallPastLen);

    act(() => {
      const dragRect = findDragRect(findGroupBox('t2'));
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 22, clientX: 500, clientY: 100 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 22, clientX: 500, clientY: 125 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 22, clientX: 500, clientY: 125 });
    });
    expect(topologyView(getState().project.topologies[0]!.source)).toEqual({
      collapsed: ['t1', 't0'],
      offsets: { t2: { dx: 0, dy: 80 } },
    });
  });
});

function parseTranslate(transform: string | null): [number, number] {
  const m = /^translate\(([-\d.]+),([-\d.]+)\)$/.exec(transform ?? '');
  if (!m) throw new Error(`Unexpected transform: ${String(transform)}`);
  return [Number(m[1]), Number(m[2])];
}

function setSvgCtmScale(svg: FakeElement, scale: number): void {
  svg.getScreenCTM = () => ({
    a: scale,
    b: 0,
    c: 0,
    d: scale,
    e: 0,
    f: 0,
    inverse: () => ({ a: 1 / scale, b: 0, c: 0, d: 1 / scale, e: 0, f: 0 }),
  });
}

describe('TopoModule validation banners and Generate Layout gating', () => {
  it('displays duplicate link errors and unmatched partition key errors and disables Generate Layout', async () => {
    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Acme Edge Switch' };
    const dupYaml = `schema: dc-lab/topology@1
name: dup-uplinks
device_set_groups:
  leaf_a: { role: leaf, count: 8, device_type: new-switch, ports: { up: p{1-8} } }
  spine_a: { role: spine, count: 8, device_type: new-switch, ports: { down: p{1-8} } }
  spine_b: { role: spine, count: 8, device_type: new-switch, ports: { down: p{1-8} } }
topo:
  - { name: uplink, from: { group: leaf_a, ports: up }, to: { group: spine_a, ports: down }, pattern: { type: round-robin, per_pair: 8 }, cable: dac-800g }
  - { name: uplink, from: { group: leaf_a, ports: up }, to: { group: spine_b, ports: down }, pattern: { type: round-robin, per_pair: 8 }, cable: dac-800g }
`;
    const mismatchYaml = `schema: dc-lab/topology@1
name: Small 2-tier fabric
device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ]
    ports: { down: etp{1-8} }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`;

    const view = await renderModule(<TopoModule />, {
      project: project({ devices: [sw], topologies: [{ id: 'dup', source: dupYaml }, { id: 'mis', source: mismatchYaml }] }),
      selected: { topo: 'dup' },
    });

    expect(view.container.textContent).toContain('topo: duplicate link name "uplink"');
    expect(view.container.textContent).toContain(
      'group leaf_a: pool up needs 16 ports per device across uplink, uplink, pool up has 8',
    );
    expect(findButtonByText(view.container, 'Generate Layout')?.disabled).toBe(true);

    act(() => {
      view.getState().select('topo', 'mis');
    });
    expect(view.container.textContent).toContain('server-t0: server has no matching t0 instance for su 3, 4');
    expect(view.container.textContent).not.toContain('No problems.');
    expect(findButtonByText(view.container, 'Generate Layout')?.disabled).toBe(true);
  });
});

describe('TopoModule group box top/left boundary clamping and drags', () => {
  it('clamps live preview and stored offset at the top/left border (x >= 4, y >= 4), keeps saved projects clean on repeated border drags, and places subsequent inward drags where released', async () => {
    const view = await renderModule(<TopoModule />, {
      project: project({ topologies: [{ id: 'topology', source: SAMPLE_TOPOLOGY }] }),
      selected: { topo: 'topology' },
    });

    const findDrawingSvg = (): FakeElement =>
      view.container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    const findGroupBoxG = (groupName: string): FakeElement =>
      findDrawingSvg().childNodes.find(
        (c): c is FakeElement =>
          c.nodeType === 1 &&
          (c as FakeElement).tagName === 'g' &&
          c.childNodes.some((t) => t.nodeType === 1 && (t as FakeElement).tagName === 'text' && t.textContent.startsWith(`${groupName} · `)),
      )!;
    const findDragRect = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement => c.nodeType === 1 && (c as FakeElement).tagName === 'rect' && c.textContent.includes('Drag to move'),
      )!;

    setSvgCtmScale(findDrawingSvg(), 0.28);
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,24)');

    act(() => {
      findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 100 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: 45 });
    });
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');

    act(() => {
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: 45 });
      findGroupBoxG('t2').click();
    });
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({
      offsets: { t2: { dx: 0, dy: -20 } },
    });

    act(() => {
      view.getState().bindFile({ name: 'topo.dclab.json' }, view.getState().project);
    });
    const pastBeforeRepeat = view.getState().past.length;
    expect(view.getState().project).toBe(view.getState().savedProject);

    act(() => {
      findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 45 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: -10 });
    });
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
    act(() => {
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: -10 });
      findGroupBoxG('t2').click();
    });
    expect(view.getState().project).toBe(view.getState().savedProject);
    expect(view.getState().past.length).toBe(pastBeforeRepeat);

    act(() => {
      findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 45 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: 85 });
    });
    const [midDownX, midDownY] = parseTranslate(findGroupBoxG('t2').getAttribute('transform'));
    expect(midDownX).toBe(820);
    expect(midDownY).toBeCloseTo(4 + 40 / 0.28, 3);

    act(() => {
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: 85 });
      findGroupBoxG('t2').click();
    });
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,147)');
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({
      offsets: { t2: { dx: 0, dy: 123 } },
    });

    const [, t0InitialY] = parseTranslate(findGroupBoxG('t0').getAttribute('transform'));
    expect(parseTranslate(findGroupBoxG('t0').getAttribute('transform'))[0]).toBe(24);

    act(() => {
      findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 500 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 145, clientY: 500 });
    });
    expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(4,${t0InitialY})`);

    act(() => {
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 145, clientY: 500 });
      findGroupBoxG('t0').click();
    });
    expect(topologyView(view.getState().project.topologies[0]!.source)?.offsets?.t0).toEqual({ dx: -20, dy: 0 });

    act(() => {
      findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 145, clientY: 500 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 185, clientY: 500 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 185, clientY: 500 });
    });
    expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(147,${t0InitialY})`);
    expect(topologyView(view.getState().project.topologies[0]!.source)?.offsets?.t0).toEqual({ dx: 123, dy: 0 });

    act(() => {
      findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 500 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 200 - 123 * 0.28, clientY: 500 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 200 - 123 * 0.28, clientY: 500 });
    });
    expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(24,${t0InitialY})`);
    expect(topologyView(view.getState().project.topologies[0]!.source)).toEqual({
      offsets: { t2: { dx: 0, dy: 123 } },
    });
  });

  it('handles half-integer baseX group boxes, legacy unclamped negative offsets, snap-back drags, pointercancel, and zoomed click jitter', async () => {
    const withHalfIntGroup = addGroup(SAMPLE_TOPOLOGY, newGroupName(SAMPLE_TOPOLOGY), {
      role: 'device',
      count: 1,
      ports: { p: 'p{1-4}' },
    });
    const legacyProj = project({
      topologies: [
        {
          id: 'topology',
          source: setTopologyView(withHalfIntGroup, { offsets: { t2: { dx: 0, dy: -196 } } }),
        },
      ],
    });
    const view = await renderModule(<TopoModule />, { project: legacyProj, selected: { topo: 'topology' } });
    act(() => {
      view.getState().bindFile({ name: 'legacy.dclab.json' }, view.getState().project);
    });

    const findDrawingSvg = (): FakeElement =>
      view.container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    const findGroupBoxG = (groupName: string): FakeElement =>
      findDrawingSvg().childNodes.find(
        (c): c is FakeElement =>
          c.nodeType === 1 &&
          (c as FakeElement).tagName === 'g' &&
          c.childNodes.some((t) => t.nodeType === 1 && (t as FakeElement).tagName === 'text' && t.textContent.startsWith(`${groupName} · `)),
      )!;
    const findDragRect = (boxG: FakeElement): FakeElement =>
      boxG.childNodes.find(
        (c): c is FakeElement => c.nodeType === 1 && (c as FakeElement).tagName === 'rect' && c.textContent.includes('Drag to move'),
      )!;

    setSvgCtmScale(findDrawingSvg(), 1);

    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
    act(() => {
      findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 40 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 40 });
    });
    expect(view.getState().project).toBe(view.getState().savedProject);

    act(() => {
      findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 150 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 150 });
    });
    expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,54)');
    expect(topologyView(view.getState().project.topologies[0]!.source)?.offsets?.t2).toEqual({ dx: 0, dy: 30 });

    expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(1131.5,933)');
    act(() => {
      findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 500, clientY: 500 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: -1500, clientY: -1500 });
    });
    expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(4,4)');
    act(() => {
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: -1500, clientY: -1500 });
    });
    expect(topologyView(view.getState().project.topologies[0]!.source)?.offsets?.group).toEqual({ dx: -1128, dy: -929 });

    act(() => {
      findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 50, clientY: 50 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 110 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 110 });
    });
    expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(54.5,64)');

    act(() => {
      view.getState().bindFile({ name: 'clean.dclab.json' }, view.getState().project);
    });
    act(() => {
      findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 280, clientY: 260 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 200, clientY: 200 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 200, clientY: 200 });
      findGroupBoxG('t1').click();
    });
    expect(view.getState().project).toBe(view.getState().savedProject);
    expect(view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(0);

    act(() => {
      findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 300, clientY: 300 });
      view.doc.defaultView.dispatch('pointercancel', { button: 0, clientX: 300, clientY: 300 });
    });
    expect(view.getState().project).toBe(view.getState().savedProject);

    setSvgCtmScale(findDrawingSvg(), 0.25);
    act(() => {
      findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 201, clientY: 200 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 201, clientY: 200 });
      findGroupBoxG('t1').click();
    });
    expect(view.getState().project).toBe(view.getState().savedProject);
    expect(view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(1);

    act(() => {
      findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 204, clientY: 200 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 204, clientY: 200 });
      findGroupBoxG('t1').click();
    });
    expect(view.getState().project).toBe(view.getState().savedProject);
    expect(view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(0);

    act(() => {
      findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 104 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 104 });
      findGroupBoxG('group').click();
    });
    expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(54.5,64)');
    expect(view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group group')).toHaveLength(1);

    act(() => {
      const paperRect = findDrawingSvg().childNodes.find((c): c is FakeElement => c.nodeType === 1 && (c as FakeElement).tagName === 'rect')!;
      findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
      view.doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 0, clientY: 0 });
      view.doc.defaultView.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
      paperRect.click();
    });
    expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(4,4)');
    expect(topologyView(view.getState().project.topologies[0]!.source)?.offsets?.group).toEqual({ dx: -1128, dy: -929 });
    expect(view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group group')).toHaveLength(1);
  });
});

describe('TopoModule unnamed link BOM SKU persistence across deletes and YAML edits', () => {
  it('preserves surviving unnamed link SKU pick, Typical power, and BOM CSV when deleting link 1 or inserting above it', async () => {
    const gpuTray = device({
      id: 'gpu-tray',
      name: 'GPU Tray 4x800G',
      category: 'server',
      power: { typicalW: 6200, maxW: 6800 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', heatSink: 'RHS', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-osfp',
      name: '64x800G OSFP Switch',
      category: 'switch',
      power: { typicalW: 1600, maxW: 2000 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', heatSink: 'IHS', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const sku1m: ItemVariant = {
      id: 'acme-aec800-1m',
      name: 'Acme SKU-AEC800-1M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC800-1M',
      specs: { typicalW: 10 },
    };
    const sku3m: ItemVariant = {
      id: 'acme-aec800-3m',
      name: 'Acme SKU-AEC800-3M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC800-3M',
      specs: { typicalW: 16 },
    };
    const unnamedTwoLinksYaml = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: gpu-tray
    count: 8
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-32}
      up: osfp{33-64}
  t1:
    role: leaf
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-32}

topo:
  - from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
`;
    const initialProj = project({
      devices: [gpuTray, sw],
      variants: [sku1m, sku3m],
      topologies: [{ id: 'example-backend', source: unnamedTwoLinksYaml }],
    });
    const view = await renderModule(<TopoModule />, { project: initialProj, selected: { topo: 'example-backend' } });

    const pnLink1 = view.container.queryAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 1',
    )[0]!;
    const pnLink2 = view.container.queryAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 2',
    )[0]!;
    setSelectValue(pnLink1, 'acme-aec800-1m');
    setSelectValue(pnLink2, 'acme-aec800-3m');

    expect(topologyBom(view.getState().project.topologies[0]!.source)?.items).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-1m',
      [linkPickKey('link 2')]: 'acme-aec800-3m',
    });
    expect(view.container.textContent).toContain('57.66 kW');

    const link1Rule = view.container.queryAll((el) => el.tagName === 'g' && el.textContent.includes('link 1 · 32'))[0]!;
    click(link1Rule);
    const deleteBtn = view.container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete link link 1')[0]!;
    click(deleteBtn);

    const afterDeleteTopo = view.getState().project.topologies[0]!;
    expect(topologyBom(afterDeleteTopo.source)?.items).toEqual({ [linkPickKey('link 1')]: 'acme-aec800-3m' });

    const lib = library(view.getState().project);
    const afterDeleteBom = estimateTopoBom(lib, parseVirtual(afterDeleteTopo.source), topologyBom(afterDeleteTopo.source) ?? {});
    expect(afterDeleteBom.cableBom).toHaveLength(1);
    expect(afterDeleteBom.cableBom[0]).toMatchObject({
      link: 'link 1',
      fromGroup: 't0',
      toGroup: 't1',
      qty: 32,
      itemId: 'acme-aec800-3m',
      vendorModel: 'Acme SKU-AEC800-3M',
      unitW: 32,
      totalW: 1024,
    });
    const totalWatts =
      afterDeleteBom.lines.reduce((s, l) => s + l.qty * l.unitW, 0) +
      afterDeleteBom.cableBom.reduce((s, r) => s + r.totalW, 0);
    expect(totalWatts).toBe(57_024);
    expect(formatPower(totalWatts)).toBe('57.02 kW');
    expect(view.container.textContent).toContain('57.02 kW');
    expect(view.container.textContent).not.toContain('56.64 kW');

    const survivingSelect = view.container.queryAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 1',
    )[0]!;
    expect(survivingSelect.value).toBe('acme-aec800-3m');

    const exportedCsv = unifiedTopoBomToCsv(lib, afterDeleteBom);
    expect(exportedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC800-3M,32,link 1 32,32,1024');
    expect(exportedCsv).not.toContain('SKU-AEC800-1M');

    const yamlEditor = view.container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;
    const brokenInsert = afterDeleteTopo.source.replace(
      'topo:\n',
      'topo:\n  - from: { group: server, ports: nic }\n    to: { group: t0, ports: down\n',
    );
    setInputValue(yamlEditor, brokenInsert);
    expect(topologyBom(view.getState().project.topologies[0]!.source)?.items).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });

    const halfTypedInsert = afterDeleteTopo.source.replace(
      'topo:\n',
      'topo:\n  - from: { group: server, ports: nic }\n    to: { group: t0, ports: down }\n',
    );
    setInputValue(yamlEditor, halfTypedInsert);
    expect(topologyBom(view.getState().project.topologies[0]!.source)?.items).toEqual({
      [linkPickKey('link 2')]: 'acme-aec800-3m',
    });

    const currentBomAfterHalf = topologyBom(view.getState().project.topologies[0]!.source);
    setInputValue(yamlEditor, setTopologyBom(unnamedTwoLinksYaml, currentBomAfterHalf));
    const afterInsertTopo = view.getState().project.topologies[0]!;
    expect(topologyBom(afterInsertTopo.source)?.items).toEqual({ [linkPickKey('link 2')]: 'acme-aec800-3m' });
    expect(
      estimateTopoBom(lib, parseVirtual(afterInsertTopo.source), topologyBom(afterInsertTopo.source) ?? {}).cableBom.map(
        (r) => [r.link, r.fromGroup, r.toGroup, r.vendorModel, r.unitW, r.totalW],
      ),
    ).toEqual([
      ['link 1', 'server', 't0', 'Generic 800G OSFP AEC', 0, 0],
      ['link 2', 't0', 't1', 'Acme SKU-AEC800-3M', 32, 1024],
    ]);
  });
});

function makeResizeDevices() {
  const gpu = device({
    id: 'gpu-4x400g',
    name: 'GPU 4x400G',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 5400, maxW: 6600 },
    psus: undefined,
    ports: [
      portGroup({ id: 'fe', label: 'FRONTEND', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['2x200G', '4x100G'] }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
    ],
  });
  const sw = device({
    id: 'sw-64x800g',
    name: '64x800G Switch',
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
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  return { gpu, sw };
}

const MULTI_TIER_TOPO = `schema: dc-lab/topology@1
name: clos-pod
device_set_groups:
  server:
    role: server
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: gpu-4x400g
    ports:
      nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 }
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp2{a-d}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16
    partitions:
      - { key: pod, count: 4 }
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp{1-4}{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{5-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp{1-16}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${pod}-\${su}", ports: nic }
    to:   { group: t0, key: "\${pod}-\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t0-t1
    from: { group: t0, key: "\${pod}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t1-t2
    from: { group: t1, ports: up }
    to:   { group: t2, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;

describe('TopoModule layout, splitters, Generate Layout toolbar, and problem surfacing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clamps BOM height to [60, 1200] and Code width to [240, 1600]', () => {
    expect(clampBomHeight(BOM_HEIGHT_DEFAULT)).toBe(300);
    expect(clampBomHeight(10)).toBe(BOM_HEIGHT_MIN);
    expect(clampBomHeight(60)).toBe(60);
    expect(clampBomHeight(485.4)).toBe(485);
    expect(clampBomHeight(2400)).toBe(BOM_HEIGHT_MAX);

    expect(clampCodeWidth(CODE_WIDTH_DEFAULT)).toBe(560);
    expect(clampCodeWidth(80)).toBe(CODE_WIDTH_MIN);
    expect(clampCodeWidth(240)).toBe(240);
    expect(clampCodeWidth(720.6)).toBe(721);
    expect(clampCodeWidth(5000)).toBe(CODE_WIDTH_MAX);
  });

  it('updates BOM height and Code width (including clamping, sequential drags, and double-click reset) with 0 domain recomputations', async () => {
    const { gpu, sw } = makeResizeDevices();
    const { usePreferences } = await import('../../state/preferences');
    const prevCollapsed = usePreferences.getState().collapsed;
    usePreferences.setState({ collapsed: { ...prevCollapsed, topoCode: false } });

    try {
      const compatSpy = vi.spyOn(hardwareMod, 'compatibleLinkCables');
      const bomSpy = vi.spyOn(bomMod, 'estimateTopoBom');
      const diagramSpy = vi.spyOn(diagramMod, 'layoutDiagram');
      const yamlSpy = vi.spyOn(yamlMod, 'parseYaml');

      const { doc, container } = await renderModule(
        async () => {
          const { TopoModule } = await import('./topo-module');
          return <TopoModule />;
        },
        {
          project: project({
            devices: [gpu, sw],
            topologies: [{ id: 'clos-pod', source: MULTI_TIER_TOPO }],
          }),
          selected: { topo: 'clos-pod' },
        },
      );

      expect(bomSpy).toHaveBeenCalledTimes(1);
      expect(diagramSpy).toHaveBeenCalledTimes(1);
      expect(compatSpy).toHaveBeenCalledTimes(3);

      const linkLabel = container.queryAll((el) => el.textContent === 'server-t0')[0]!;
      expect(linkLabel).toBeDefined();
      act(() => {
        linkLabel.dispatch('click');
      });

      const splitEl = container.queryAll((el) => el.classList.contains('topo-split'))[0]!;
      const bomSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'BOM height')[0]!;
      const codeSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'Code width')[0]!;
      expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');

      compatSpy.mockClear();
      bomSpy.mockClear();
      diagramSpy.mockClear();
      yamlSpy.mockClear();

      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 1, clientY: 600 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(true);

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 540 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('360px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 450 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: -2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('1200px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('60px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 480 });
        bomSplitter.dispatch('pointerup', { pointerId: 1, clientY: 480 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('420px');
      });

      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 2, clientY: 500 });
        bomSplitter.dispatch('pointermove', { pointerId: 2, buttons: 1, clientY: 470 });
        bomSplitter.dispatch('pointerup', { pointerId: 2, clientY: 470 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        bomSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      });

      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 560 });
        expect(doc.body.classList.contains('resizing')).toBe(true);

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 640 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('640px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 50 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('240px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 2800 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('1600px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 680 });
        codeSplitter.dispatch('pointerup', { pointerId: 3, clientX: 680 });
        expect(doc.body.classList.contains('resizing')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('680px');
      });

      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 680 });
        codeSplitter.dispatch('pointermove', { pointerId: 4, buttons: 1, clientX: 720 });
        codeSplitter.dispatch('pointerup', { pointerId: 4, clientX: 720 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('720px');

        codeSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');
      });

      expect(compatSpy).toHaveBeenCalledTimes(0);
      expect(bomSpy).toHaveBeenCalledTimes(0);
      expect(diagramSpy).toHaveBeenCalledTimes(0);
      expect(yamlSpy).toHaveBeenCalledTimes(0);
    } finally {
      usePreferences.setState({ collapsed: prevCollapsed });
    }
  });

  it('enables or disables Generate Layout in TopoDiagramPane and commits layout + YAML write-back atomically in one undo step', async () => {
    const srvDev = device({
      id: 'srv-2u',
      name: '2U Server',
      category: 'server',
      height: { units: 2 },
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const swDev = device({
      id: 'sw-osfp',
      name: '64x800G Switch',
      category: 'switch',
      height: { units: 2 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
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

    const validTopo: Topology = {
      id: 'pod-topo',
      source: [
        'schema: dc-lab/topology@1',
        'name: Pod Alpha',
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
    const emptyGroupsTopo: Topology = {
      id: 'empty-topo',
      source: 'schema: dc-lab/topology@1\nname: empty\ndevice_set_groups: {}\ntopo: []\n',
    };
    const brokenYamlTopo: Topology = {
      id: 'broken-topo',
      source: 'schema: dc-lab/topology@1\nname: [\n',
    };

    const virtual = parseVirtual(validTopo.source);
    const htmlValid = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={validTopo.id}
        topoName={topologyName(validTopo.source) || validTopo.id}
        virtual={virtual}
        diagram={diagramMod.layoutDiagram(virtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={true}
        yamlValid={true}
        generateDisabledReason={undefined}
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlValid).toMatch(/<button[^>]*>Generate Layout<\/button>/);
    expect(htmlValid).not.toMatch(/<button[^>]*disabled=""[^>]*>Generate Layout<\/button>/);

    const emptyVirtual = parseVirtual(emptyGroupsTopo.source);
    const htmlEmpty = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={emptyGroupsTopo.id}
        topoName={topologyName(emptyGroupsTopo.source) || emptyGroupsTopo.id}
        virtual={emptyVirtual}
        diagram={diagramMod.layoutDiagram(emptyVirtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={false}
        yamlValid={true}
        generateDisabledReason="Add at least one device set group before generating a layout"
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlEmpty).toMatch(/<button[^>]*disabled=""[^>]*title="[^"]*device set group[^"]*"[^>]*>Generate Layout<\/button>/i);

    const brokenVirtual = parseVirtual(brokenYamlTopo.source);
    const htmlBroken = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={brokenYamlTopo.id}
        topoName={topologyName(brokenYamlTopo.source) || brokenYamlTopo.id}
        virtual={brokenVirtual}
        diagram={diagramMod.layoutDiagram(brokenVirtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={false}
        yamlValid={false}
        generateDisabledReason="Fix the YAML problems before generating a layout"
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlBroken).toMatch(/<button[^>]*disabled=""[^>]*title="[^"]*YAML[^"]*"[^>]*>Generate Layout<\/button>/i);

    const { useAppStore } = await import('../../state/store');
    const prev = useAppStore.getState();
    try {
      const proj = project({
        devices: [srvDev, swDev],
        rackDesigns: [srvRack, torRack],
        topologies: [validTopo, emptyGroupsTopo, brokenYamlTopo],
      });
      useAppStore.getState().setProject(proj);
      useAppStore.getState().setTab('topo');
      const lib = library(proj);
      const commit1 = buildGeneratedLayoutCommit({
        topo: validTopo,
        virtual,
        lib,
        rackDesigns: [srvRack, torRack],
        existingLayouts: [],
        layoutName: topologyName(validTopo.source) || validTopo.id,
        dcSpec: virtual.dc,
      });
      applyGeneratedLayoutToStore(validTopo.id, commit1);
      expect(useAppStore.getState().tab).toBe('layout');
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(commit1.nextSource);
      expect(useAppStore.getState().past).toHaveLength(1);

      useAppStore.getState().undo();
      expect(useAppStore.getState().project.layouts).toHaveLength(0);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(validTopo.source);

      useAppStore.getState().redo();
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(commit1.nextSource);
    } finally {
      useAppStore.setState(prev);
    }
  });

  it('renders Topology name only in topo.left-top.meta, DC spec fields in order with summary in topo.left-bottom.dc-spec, and surfaces device ID and partition problems in topo.right.problems', async () => {
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('./topo-module');
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      let topoSrc = `schema: dc-lab/topology@1
name: pod-alpha
device_set_groups:
  g1:
    role: compute
    count: 2
    id_format: "fixed-id"
    ports:
      p: e{1-2}
  g2:
    role: leaf
    count: 1
    id_format: "{dc.id}-{bogus.var}"
    ports:
      p: e{1-2}
`;
      topoSrc = setDcField(topoSrc, 'id', 'dc-north');
      topoSrc = setDcField(topoSrc, 'colo_rows', 4);
      topoSrc = setDcField(topoSrc, 'colo_columns', 8);
      topoSrc = setDcField(topoSrc, 'colo_power_kw', 30000);
      topoSrc = setDcField(topoSrc, 'row_blocks', 4);
      topoSrc = setDcField(topoSrc, 'rows_per_block', 10);
      topoSrc = setDcField(topoSrc, 'tiles_per_row', 40);
      topoSrc = setDcField(topoSrc, 'row_power_kw', 750);

      const nextProject = project({
        topologies: [{ id: 'topo-test', source: setTopologyName(topoSrc, 'Pod Alpha') }],
      });
      const nextSelected = { ...prevSelected, topo: 'topo-test' };
      Object.assign(initial, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });

      const html = renderToStaticMarkup(<TopoModule />);
      const metaMatch = /<div class="pad topo-name">([\s\S]*?)<\/div>/.exec(html);
      expect(metaMatch).not.toBeNull();
      expect(metaMatch![1]).toContain('aria-label="Topology name"');
      expect(metaMatch![1]).not.toContain('aria-label="DC id"');
      expect(metaMatch![1]).not.toContain('Colo rows');
      expect(html).not.toContain('topo-dc-grid');

      expect(html).toContain('<h3>DC spec</h3>');
      expect(html).not.toContain('aria-label="Colos"');
      const dcOrder = [
        'aria-label="DC id"',
        'aria-label="Colo rows"',
        'aria-label="Colo columns"',
        'aria-label="Colo power (kW)"',
        'aria-label="Row blocks"',
        'aria-label="Rows / block"',
        'aria-label="Tiles / row"',
        'aria-label="Row power (kW)"',
      ].map((needle) => html.indexOf(needle));
      expect(dcOrder[0]).toBeGreaterThan(-1);
      for (let i = 1; i < dcOrder.length; i++) {
        expect(dcOrder[i]).toBeGreaterThan(dcOrder[i - 1]!);
      }
      expect(html).toContain('placeholder="topo-test"');
      expect(html).toMatch(/aria-label="DC id"[^>]*value="dc-north"/);
      expect(html).toMatch(/aria-label="Colo rows"[^>]*value="4"/);
      expect(html).toMatch(/aria-label="Colo columns"[^>]*value="8"/);
      expect(html).toMatch(/aria-label="Colo power \(kW\)"[^>]*value="30000"/);
      expect(html).toMatch(/aria-label="Row blocks"[^>]*value="4"/);
      expect(html).toMatch(/aria-label="Rows \/ block"[^>]*value="10"/);
      expect(html).toMatch(/aria-label="Tiles \/ row"[^>]*value="40"/);
      expect(html).toMatch(/aria-label="Row power \(kW\)"[^>]*value="750"/);
      expect(html).toMatch(
        /aria-label="DC summary"[^>]*>4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC<\/p>/,
      );
      expect(html).toContain('group g1: duplicate device id &quot;fixed-id&quot;');
      expect(html).toContain('group g2: id_format &quot;{dc.id}-{bogus.var}&quot; uses unknown variable &quot;{bogus.var}&quot;');

      const unclosedSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], 'tor-{device.index');
      const unmatchedSrc = setGroupField(unclosedSrc, 't1', ['id_format'], 'leaf-device.index}');
      const badProject = project({
        topologies: [
          { id: 'topo-malformed', source: setTopologyName(unmatchedSrc, 'Malformed') },
          {
            id: 'topo-part-problems',
            source: `schema: dc-lab/topology@1
name: part-problems
device_set_groups:
  server:
    role: server
    count: 129024
    partitions:
      - { key: su, sizes: { "1-511": 252, "512": 126 } }
    ports:
      nic: p{1-8}
  g_bad:
    role: tor
    count: 24
    partitions:
      - { key: plane, count: 4, per: su }
      - { key: su, count: 2 }
      - { key: pod, count: 3, per: missing }
      - { key: rack, count: 2, per: [plane, su] }
    ports:
      p: e1
`,
          },
        ],
      });

      const malformedSel = { ...prevSelected, topo: 'topo-malformed' };
      Object.assign(initial, { project: badProject, selected: malformedSel });
      useAppStore.setState({ project: badProject, selected: malformedSel });
      const malformedHtml = renderToStaticMarkup(<TopoModule />);
      expect(malformedHtml).toContain('unclosed &quot;{&quot;');
      expect(malformedHtml).toContain('unmatched &quot;}&quot;');

      const partSel = { ...prevSelected, topo: 'topo-part-problems' };
      Object.assign(initial, { project: badProject, selected: partSel });
      useAppStore.setState({ project: badProject, selected: partSel });
      const partHtml = renderToStaticMarkup(<TopoModule />);
      expect(partHtml).toContain('group server: partition su sizes add up to 128898, count is 129024');
      expect(partHtml).toContain('group g_bad: partition plane: per &quot;su&quot; must name a partition written above it');
      expect(partHtml).toContain('group g_bad: partition pod: per &quot;missing&quot; is not a partition key of g_bad');
      expect(partHtml).toContain('group g_bad: partition rack: per takes one parent key; nest partitions as a chain instead');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('keeps the YAML editor caret in place while renaming a dragged group or a link with a Link BOM pick', async () => {
    const typeAtLiveCaret = (textarea: FakeElement, text: string) => {
      const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      for (const ch of text) {
        act(() => {
          const start = textarea.selectionStart ?? textarea.value.length;
          const end = textarea.selectionEnd ?? start;
          const next = `${textarea.value.slice(0, start)}${ch}${textarea.value.slice(end)}`;
          valueSetter.call(textarea, next);
          textarea.setSelectionRange(start + ch.length, start + ch.length);
          textarea.dispatch('input', { bubbles: true });
        });
      }
    };

    const draggedSource = setTopologyView(SAMPLE_TOPOLOGY, { offsets: { t2: { dx: 179, dy: 107 } } });
    const groupView = await renderModule(<TopoModule />, {
      project: project({ topologies: [{ id: 'topo-dragged', source: draggedSource }] }),
      tab: 'topo',
      selected: { topo: 'topo-dragged' },
    });

    const groupEditor = groupView.container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;
    groupEditor.focus();
    const t2Pos = groupEditor.value.indexOf('  t2:') + 4;
    groupEditor.setSelectionRange(t2Pos, t2Pos);

    typeAtLiveCaret(groupEditor, 'xy');

    expect(groupEditor.value).toContain('  t2xy:');
    expect(groupEditor.value).not.toContain('\ny');
    expect(groupEditor.selectionStart).toBe(t2Pos + 2);
    expect(groupEditor.selectionEnd).toBe(t2Pos + 2);
    expect(groupView.container.textContent).not.toContain('expected "key: value"');
    expect(findGroupBoxG(groupView.container, 't2xy')).toBeDefined();

    const mpoItem: ItemVariant = {
      id: 'mpo12-smf-item',
      name: 'Acme MPO12-SMF-3M',
      target: 'cable',
      itemId: 'mpo12-smf',
      vendor: 'Acme',
      model: 'MPO12-SMF-3M',
      specs: {},
    };
    const linkBaseYaml = `schema: dc-lab/topology@1
name: Link Rename

device_set_groups:
  server:
    role: server
    count: 4
    ports:
      nic: { ports: "p{1-2}", optic: osfp-800g-dr4 }
  leaf:
    role: tor
    count: 2
    ports:
      down: { ports: "p{1-4}", optic: osfp-800g-dr4-ihs }
      up: { ports: "p{5-8}", optic: osfp-800g-dr4-ihs }
  spine:
    role: spine
    count: 2
    ports:
      down: { ports: "p{1-4}", optic: osfp-800g-dr4-ihs }

topo:
  - name: server-leaf
    from: { group: server, ports: nic }
    to: { group: leaf, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
  - name: leaf-spine
    from: { group: leaf, ports: up }
    to: { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const linkPickedSource = setTopologyBom(linkBaseYaml, {
      items: { [linkPickKey('server-leaf')]: mpoItem.id },
    });
    const linkView = await renderModule(<TopoModule />, {
      project: project({
        variants: [mpoItem],
        topologies: [{ id: 'topo-link-bom', source: linkPickedSource }],
      }),
      tab: 'topo',
      selected: { topo: 'topo-link-bom' },
    });

    const linkEditor = linkView.container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;
    linkEditor.focus();
    const linkPos = linkEditor.value.indexOf('- name: server-leaf') + '- name: server-'.length;
    linkEditor.setSelectionRange(linkPos, linkPos);

    typeAtLiveCaret(linkEditor, 'to-');

    expect(linkEditor.value).toContain('- name: server-to-leaf');
    expect(linkEditor.value).toContain('link:server-to-leaf: mpo12-smf-item');
    expect(linkEditor.selectionStart).toBe(linkPos + 3);
    expect(linkEditor.selectionEnd).toBe(linkPos + 3);
    expect(linkView.container.textContent).toContain('No problems.');
    expect(topologyBom(linkView.getState().project.topologies[0]!.source)).toEqual({
      items: { [linkPickKey('server-to-leaf')]: mpoItem.id },
    });
  });
});
