import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { ItemVariant } from '../../domain/items/types';
import { serializeProject } from '../../domain/project/serializer';
import { estimateTopoBom } from '../../domain/topo/bom';
import { addLink } from '../../domain/topo/edit';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual, setTopologyView, topologyBom, topologyName, topologyView } from '../../domain/topo/virtual';
import { device, library, portGroup, project } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { click, clickButton, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { TopoModule } from './topo-module';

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
