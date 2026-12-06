import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { planCable } from '../../domain/design/cable-assign';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import type { RackDesign } from '../../domain/design/types';
import { assignTiles, displayRackLabel } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import { computeDcMetrics } from '../../domain/layout/metrics';
import * as topoTraceMod from '../../domain/layout/topo-trace';
import { parseVirtual } from '../../domain/topo/virtual';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { loadExampleProject } from '../../test/examples';
import { click, clickButton, renderModule } from '../../test/ui';
import { buildGeneratedLayoutCommit } from '../topo/generate-layout-dialog';
import { planPointToClient } from './plan-point';

afterEach(() => {
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  vi.restoreAllMocks();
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
