import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { ItemVariant } from '../../domain/items/types';
import {
  estimateTopoBom,
  linkPickKey,
  setTopologyBom,
  topologyBom,
  unifiedTopoBomToCsv,
} from '../../domain/topo/bom';
import { addGroup, newGroupName } from '../../domain/topo/edit';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual, setTopologyView, topologyView } from '../../domain/topo/virtual';
import { formatPower } from '../../domain/units';
import { device, library, portGroup, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, findButtonByText, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { TopoModule } from './topo-module';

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
