import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { planCable } from '../../domain/design/cable-assign';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import type { RackDesign } from '../../domain/design/types';
import { assignTiles, displayRackLabel } from '../../domain/layout/assign';
import { newLayout } from '../../domain/layout/factory';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import { bypassPassThrough, traceDrawing } from '../../domain/layout/topo-trace';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { clickButton, renderModule } from '../../test/ui';
import { LayoutModule } from './layout-module';

afterEach(() => {
  useTraces.setState({ traces: [], openId: undefined });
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
    const view = await renderModule(<LayoutModule />, {
      project: project({ devices: [passPanel, sidepodPanel, swOsfp], racks: [splitRack], rackDesigns: [sfr], layouts: [dcLayout] }),
      tab: 'layout',
      selected: { layout: dcLayout.id },
    });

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
      expect(bypassPassThrough(liveLib, liveTrace.links, liveLookup, liveLayout)).toHaveLength(3);
      const collapsed = traceDrawing(liveLib, liveLookup, liveLayout, liveTrace, new Set(), true);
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
