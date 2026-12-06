import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { planCable, usedConnectors } from '../../domain/design/cable-assign';
import { cableRunEndOrientation } from '../../domain/design/cabling';
import { endpointKey, reconcileDesignPorts, toggleCrossRack } from '../../domain/design/cross-rack';
import type { ViewFilter } from '../../domain/design/device-filter';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import type { CableEndpoint, CableRun, RackDesign } from '../../domain/design/types';
import { newCable } from '../../domain/optics/factory';
import type { CableMedia } from '../../domain/optics/types';
import type { SideSlot } from '../../domain/rack/side-elements';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { loadExampleProject } from '../../test/examples';
import { click, render } from '../../test/ui';
import { paint } from '../../theme/paint';
import { routeCablingLines, type LegAnchor } from './cabling-lines';
import { CablingView, computeCablingLayout } from './cabling-view';
import { DesignInspector, type InspectorTab } from './design-inspector';
import type { DesignEditor } from './use-design-editor';

const noopEditor: DesignEditor = {
  rename: () => {},
  setAbbr: () => {},
  setTemplate: () => {},
  addDevice: () => ({}),
  duplicatePlacement: () => ({}),
  moveTo: () => undefined,
  updatePlacement: () => {},
  setRepeat: () => undefined,
  removePlacement: () => {},
  setCrossRack: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

const makeFilter = (devices: string[] = [], cables: string[] = []): ViewFilter => ({
  hiddenDevices: new Set(devices),
  hiddenCables: new Set(cables),
});

describe('CablingView sidepod layout and connector ordering', () => {
  const twoUnitSlots: SideSlot[] = Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 }));
  const rack = rackFrame({
    id: 'rack-48-pods',
    units: 48,
    widthMm: 600,
    sideElements: [
      {
        id: 'pdu-bay-l',
        name: 'PDU bay L',
        side: 'left',
        widthMm: 100,
        depthMm: 1000,
        slots: [{ position: 1, units: 48 }],
        weightKg: 5,
        accepts: ['pdu'],
        faces: 'rear',
        inside: true,
      },
      {
        id: 'sidepod-l',
        name: 'Sidepod L',
        side: 'left',
        widthMm: 300,
        depthMm: 1000,
        slots: twoUnitSlots,
        weightKg: 40,
        faces: 'both',
      },
      {
        id: 'sidepod-r',
        name: 'Sidepod R',
        side: 'right',
        widthMm: 300,
        depthMm: 1000,
        slots: twoUnitSlots,
        weightKg: 40,
        faces: 'both',
      },
    ],
  });

  const panelTopDown = device({
    id: 'spp-top-down',
    category: 'sidepod-patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'f1',
        label: 'Front 1-6',
        formFactor: 'MMC-16',
        count: 6,
        speedGbps: 0,
        lanes: 16,
        connectorsPerPort: 6,
        connectorLayout: 'stacked-top-down',
        passThrough: { rearId: 'r1', rearLabel: 'Rear 1-6', rearCableGender: 'female' },
      }),
      portGroup({
        id: 'f2',
        label: 'Front 7-8',
        formFactor: 'MMC-16',
        count: 2,
        speedGbps: 0,
        lanes: 16,
        faceRow: 1,
        firstNumber: 7,
        connectorLayout: 'side-by-side',
        passThrough: { rearId: 'r2', rearLabel: 'Rear 7-8', rearCableGender: 'female' },
      }),
    ],
  });
  const panelBottomUp = device({
    ...panelTopDown,
    id: 'spp-bottom-up',
    ports: panelTopDown.ports.map((g) => (g.id === 'f1' ? { ...g, connectorLayout: 'stacked' as const } : g)),
  });
  const switch2ru = device({
    id: 'sw-2ru',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'p', label: 'Ports', formFactor: 'MMC-16', count: 8, rows: 2, speedGbps: 0, lanes: 16 }),
      portGroup({ id: 'm', label: 'Rear', formFactor: 'MMC-16', count: 2, face: 'rear', speedGbps: 0, lanes: 16 }),
    ],
  });
  const vPdu = device({ id: 'pdu-v', category: 'pdu', height: { units: 0 } });
  const lib = library({ devices: [panelTopDown, panelBottomUp, switch2ru, vPdu], racks: [rack] });

  const ep = (placementId: string, portRef: string, connector?: number): CableEndpoint => ({
    placementId,
    portRef,
    ...(connector ? { connector } : {}),
  });
  const run = (id: string, from: CableEndpoint, to: CableEndpoint, route: CableRun['route']): CableRun => ({
    id,
    from: [from],
    to: [to],
    route,
    mediaId: 'mmc-smf',
    quantity: 1,
  });

  function makeDesign(panelId = panelTopDown.id): RackDesign {
    return rackDesign({
      id: 'd',
      templateId: rack.id,
      placements: [
        newPlacement('sw1', switch2ru.id, 'SW1', { kind: 'rack', position: 35, face: 'front' }),
        newPlacement('pl1', panelId, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 7 }),
        newPlacement('pr1', panelId, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 7 }),
        newPlacement('pl2', panelId, 'SPP3', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('pdu1', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
      cables: [
        run('c1', ep('sw1', 'p/1'), ep('pl1', 'f1/1', 1), 'left'),
        run('c2', ep('sw1', 'p/2'), ep('pr1', 'f1/1', 1), 'right'),
        run('c3', ep('sw1', 'p/3'), ep('pl1', 'f1/2', 3), 'left'),
      ],
    });
  }

  it('orders stacked-top-down connectors downward and flips order for stacked bottom-up', () => {
    const ys = (panelId: string) => {
      const layout = computeCablingLayout(lib, makeDesign(panelId), ['front', 'rear']);
      const dev = layout.devices.find((x) => x.p.id === 'pl1' && x.face === 'front')!;
      return [1, 2, 3, 4, 5, 6].map((c) => dev.legs.find((l) => l.ep.portRef === 'f1/1' && l.ep.connector === c)!.y);
    };
    const down = ys(panelTopDown.id);
    expect(down).toEqual([...down].sort((a, b) => a - b));
    expect(new Set(down).size).toBe(6);
    expect(ys(panelBottomUp.id)).toEqual([...down].reverse());
  });

  it('aligns RU-high side devices on the row of the rack devices they overlap and routes lines without crossing other connectors', () => {
    const layout = computeCablingLayout(lib, makeDesign(), ['front', 'rear']);
    const box = (id: string, face: 'front' | 'rear') => layout.devices.find((x) => x.p.id === id && x.face === face)!;

    for (const face of ['front', 'rear'] as const) {
      const [pl, sw, pr] = [box('pl1', face), box('sw1', face), box('pr1', face)];
      expect(pl && sw && pr, face).toBeTruthy();
      expect(pl.y, face).toBe(sw.y);
      expect(pr.y, face).toBe(sw.y);
      expect(pl.x + pl.w, face).toBeLessThan(sw.x);
      expect(sw.x + sw.w, face).toBeLessThan(pr.x);
    }
    expect(box('pl1', 'rear').y).toBe(box('pl1', 'front').y);
    expect(box('pl1', 'rear').legs.some((l) => l.ep.portRef.startsWith('r1/'))).toBe(true);
    expect(box('pl2', 'front').y + box('pl2', 'front').h).toBeLessThan(box('sw1', 'front').y);
    expect(layout.leftSide.map((x) => x.p.id)).toEqual(['pdu1']);
    expect(layout.devices.filter((x) => x.p.id === 'pl1')).toHaveLength(2);

    const legs = layout.devices.flatMap((x) => x.legs);
    expect(layout.lines.map((l) => l.runId).sort()).toEqual(['c1', 'c2', 'c3']);
    for (const line of layout.lines) {
      const [p0, p1] = line.points;
      expect(p1![0], line.key).toBe(p0![0]);
      expect(p1![1], line.key).toBeGreaterThan(p0![1]);
      const own = (l: (typeof legs)[number]) =>
        [line.a, line.b].some(
          (e) =>
            e.placementId === l.ep.placementId &&
            e.portRef === l.ep.portRef &&
            (e.connector === undefined || e.connector === l.ep.connector),
        );
      for (let i = 0; i + 1 < line.points.length; i++) {
        const [[x1, y1], [x2, y2]] = [line.points[i]!, line.points[i + 1]!];
        const crossed = legs.find(
          (l) =>
            !own(l) &&
            Math.max(x1, x2) > l.x - 1 &&
            Math.min(x1, x2) < l.x + l.w + 1 &&
            Math.max(y1, y2) > l.y - 1 &&
            Math.min(y1, y2) < l.y + l.h + 1,
        );
        expect(crossed && endpointKey(crossed.ep), `${line.key} segment ${i}`).toBeUndefined();
      }
    }
  });
});

describe('CablingView interactive sweeps, filters, and Port: any expansion', () => {
  const frame42 = rackFrame({ id: 'rack-42', units: 42 });
  const qsfp28Switch = device({
    id: 'sw-q28',
    ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 12, speedGbps: 100, lanes: 4 })],
    psus: { count: 2, inlet: 'C14', ratedW: 1000 },
  });

  it('keeps compatible cables selectable and renders mismatch, occupied, cross-rack, and incompatible warnings during interactive sweeps', async () => {
    const lib = library({ devices: [qsfp28Switch], racks: [frame42] });
    let liveDesign: RackDesign = rackDesign({
      id: 'd-repro',
      templateId: frame42.id,
      placements: [
        newPlacement('sw1', qsfp28Switch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    let selectedCableId: string | undefined;
    let seq = 1;

    const makeView = () => (
      <CablingView
        lib={lib}
        design={liveDesign}
        editor={{
          ...noopEditor,
          setCrossRack: (crossRack) => {
            liveDesign = reconcileDesignPorts(lib, { ...liveDesign, crossRack });
            view.rerender(makeView());
          },
          addCables: (runs) => {
            const ids: string[] = [];
            const added = runs.map((r) => {
              const id = `c-${seq++}`;
              ids.push(id);
              return { ...r, id };
            });
            liveDesign = reconcileDesignPorts(lib, { ...liveDesign, cables: [...liveDesign.cables, ...added] });
            view.rerender(makeView());
            return ids;
          },
        }}
        selectedCableId={selectedCableId}
        onSelectCable={(id) => {
          selectedCableId = id;
          view.rerender(makeView());
        }}
      />
    );

    const view = await render(makeView());
    const { container } = view;

    const clickPort = (dataK: string) => {
      const rect = container.queryAll((el) => el.getAttribute('data-k') === dataK)[0];
      expect(rect, `missing connector rect ${dataK}`).toBeDefined();
      act(() => {
        rect!.dispatch('pointerdown', { button: 0, pointerId: 1 });
      });
    };
    const cableSelect = () => container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const labels = () => container.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
    const warns = () => container.queryAll((el) => el.classList.contains('warn')).map((el) => el.textContent);
    const buttons = () => container.queryAll((el) => el.tagName === 'BUTTON');

    for (const i of [1, 2, 3, 4]) clickPort(`sw2|qsfp28/${i}|`);
    for (const i of [1, 2, 3]) clickPort(`sw1|qsfp28/${i}|`);

    expect(labels()[0]).toContain('Cable (2 fit)');
    expect(cableSelect().disabled).toBe(false);
    expect(cableSelect().options.map((o) => o.textContent)).toEqual(['100G QSFP28 AOC', '100G QSFP28 DAC']);
    expect(warns()).toEqual(['4 cable(s) on A but 3 on B']);
    expect(buttons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

    clickPort('sw1|qsfp28/4|');
    expect(warns()).toEqual([]);
    const assign4Btn = buttons().find((b) => b.textContent === 'Assign 4 cables')!;
    expect(assign4Btn.disabled).toBe(false);
    click(assign4Btn);
    expect(liveDesign.cables).toHaveLength(4);

    clickPort('sw2|qsfp28/1|');
    clickPort('sw1|qsfp28/5|');
    expect(labels()[0]).toContain('Cable (2 fit)');
    expect(warns()).toEqual(['SW2 qsfp28/1 is already connected']);
    expect(buttons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

    click(buttons().find((b) => b.textContent === 'Clear')!);
    for (const i of [5, 6, 7, 8]) clickPort(`sw2|qsfp28/${i}|`);
    click(buttons().find((b) => b.textContent === 'Mark cross-rack')!);
    expect(liveDesign.crossRack).toHaveLength(4);

    clickPort('sw2|qsfp28/5|');
    clickPort('sw1|qsfp28/5|');
    expect(labels()[0]).toContain('Cable (2 fit)');
    expect(warns()).toEqual(['SW2 qsfp28/5 is a cross-rack port']);
    expect(buttons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

    click(buttons().find((b) => b.textContent === 'Clear')!);
    clickPort('sw2|qsfp28/9|');
    clickPort('sw1|psu/1|');
    expect(labels()[0]).toContain('Cable (0 fit)');
    expect(cableSelect().disabled).toBe(true);
    expect(cableSelect().options.map((o) => o.textContent)).toEqual(['No cable fits the selection']);
  });

  it('preserves cabled port fill and danger color when cable items or peer devices are hidden by ViewFilter', async () => {
    const lib = library({ devices: [qsfp28Switch], racks: [frame42] });
    const design = rackDesign({
      id: 'd-dac',
      name: 'Leaf Rack',
      abbr: 'LF',
      templateId: frame42.id,
      placements: [
        newPlacement('p-1', qsfp28Switch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p-2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
      cables: [1, 2, 3, 4].map((i) => ({
        id: `c-${i}`,
        from: [{ placementId: 'p-2', portRef: `qsfp28/${i}` }],
        to: [{ placementId: 'p-1', portRef: `qsfp28/${i}` }],
        route: 'left' as const,
        mediaId: 'dac-100g',
        quantity: 1,
      })),
    });

    const baseLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(baseLayout.lines).toHaveLength(4);
    for (let i = 1; i <= 4; i++) {
      expect(baseLayout.used.get(`p-2|qsfp28/${i}|`)).toBe(`c-${i}`);
      expect(baseLayout.used.get(`p-1|qsfp28/${i}|`)).toBe(`c-${i}`);
    }

    const rectFillInHtml = (html: string, key: string): string | undefined => {
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`<rect[^>]*data-k="${escaped}"[^>]*fill="([^"]+)"`).exec(html)?.[1];
    };

    const baseHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(baseHtml.match(/<polyline\b/g) ?? []).toHaveLength(4);
    expect(rectFillInHtml(baseHtml, 'p-2|qsfp28/1|')).toBe('#cad1dc');
    expect(rectFillInHtml(baseHtml, 'p-1|qsfp28/4|')).toBe('#cad1dc');
    expect(rectFillInHtml(baseHtml, 'p-2|qsfp28/5|')).toBe('none');

    const hideCableFilter = makeFilter([], ['dac-100g']);
    const hideCableLayout = computeCablingLayout(lib, design, ['front', 'rear'], hideCableFilter);
    expect(hideCableLayout.lines).toHaveLength(0);
    expect(hideCableLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual([
      'front:SW2',
      'front:SW1',
      'rear:SW2',
      'rear:SW1',
    ]);
    const hideCableHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} filter={hideCableFilter} onSelectCable={() => {}} />,
    );
    expect(hideCableHtml.match(/<polyline\b/g) ?? []).toHaveLength(0);
    for (let i = 1; i <= 4; i++) {
      expect(rectFillInHtml(hideCableHtml, `p-2|qsfp28/${i}|`)).toBe('#cad1dc');
      expect(rectFillInHtml(hideCableHtml, `p-1|qsfp28/${i}|`)).toBe('#cad1dc');
    }
    expect(rectFillInHtml(hideCableHtml, 'p-2|qsfp28/5|')).toBe('none');

    const hidePeerFilter = makeFilter(['p-1']);
    const hidePeerLayout = computeCablingLayout(lib, design, ['front', 'rear'], hidePeerFilter);
    expect(hidePeerLayout.lines).toHaveLength(0);
    expect(hidePeerLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual(['front:SW2', 'rear:SW2']);
    const hidePeerHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} filter={hidePeerFilter} onSelectCable={() => {}} />,
    );
    expect(hidePeerHtml.match(/<polyline\b/g) ?? []).toHaveLength(0);
    expect(hidePeerHtml).not.toContain('>SW1<');
    for (let i = 1; i <= 4; i++) {
      expect(rectFillInHtml(hidePeerHtml, `p-2|qsfp28/${i}|`)).toBe('#cad1dc');
    }
    expect(rectFillInHtml(hidePeerHtml, 'p-2|qsfp28/5|')).toBe('none');

    const faultyDesign: RackDesign = {
      ...design,
      cables: [
        {
          id: 'c-over',
          from: [{ placementId: 'p-2', portRef: 'qsfp28/1' }],
          to: [{ placementId: 'p-1', portRef: 'qsfp28/1' }],
          route: 'left',
          mediaId: 'dac-100g',
          quantity: 1,
          lengthM: 25,
        },
      ],
    };
    const faultyFiltered = computeCablingLayout(lib, faultyDesign, ['front', 'rear'], hideCableFilter);
    expect(faultyFiltered.lines).toHaveLength(0);
    expect(faultyFiltered.runColor.get('c-over')).toBe(paint.danger);

    const exampleProject = await loadExampleProject();
    const exampleLib = library(exampleProject);
    const t0Rack = exampleProject.rackDesigns.find((d) => d.abbr === 'T0')!;
    const cat6aEndpoints = t0Rack.cables
      .filter((c) => c.mediaId === 'cat6a')
      .flatMap((c) => [...c.from, ...c.to])
      .map((ep) => endpointKey(ep));
    expect(cat6aEndpoints).toHaveLength(42);

    const t0FilteredHtml = renderToStaticMarkup(
      <CablingView
        lib={exampleLib}
        design={t0Rack}
        editor={noopEditor}
        filter={makeFilter([], ['cat6a'])}
        onSelectCable={() => {}}
      />,
    );
    for (const k of cat6aEndpoints) {
      expect(rectFillInHtml(t0FilteredHtml, k)).toBe('#b0d2fd');
    }
  });

  it('preserves cabled hover status, opens hidden runs in DesignInspector on click, and avoids phantom focus veils', async () => {
    const lib = library({ devices: [qsfp28Switch], racks: [frame42] });
    let liveDesign: RackDesign = reconcileDesignPorts(
      lib,
      rackDesign({
        id: 'd-live',
        name: 'Leaf Rack',
        abbr: 'LF',
        templateId: frame42.id,
        placements: [
          newPlacement('p-1', qsfp28Switch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          newPlacement('p-2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
          newPlacement('p-3', qsfp28Switch.id, 'SW3', { kind: 'rack', position: 3, face: 'front' }),
        ],
        cables: [1, 2, 3, 4].map((i) => ({
          id: `c-${i}`,
          from: [{ placementId: 'p-2', portRef: `qsfp28/${i}` }],
          to: [{ placementId: 'p-1', portRef: `qsfp28/${i}` }],
          route: 'left' as const,
          mediaId: 'dac-100g',
          quantity: 1,
        })),
      }),
    );
    liveDesign = {
      ...liveDesign,
      crossRack: toggleCrossRack(liveDesign, [{ placementId: 'p-3', portRef: 'qsfp28/1' }], lib).crossRack,
    };

    let liveFilter: ViewFilter = makeFilter([], ['dac-100g']);
    let liveTab: InspectorTab = 'summary';
    let livePlacementId: string | undefined;
    let liveCableId: string | undefined;

    const editor: DesignEditor = {
      ...noopEditor,
      setCrossRack: (crossRack) => {
        liveDesign = { ...liveDesign, crossRack };
        view.rerender(makeTree());
      },
    };
    const makeTree = () => (
      <div>
        <CablingView
          lib={lib}
          design={liveDesign}
          editor={editor}
          selectedCableId={liveCableId}
          filter={liveFilter}
          onSelectCable={(id) => {
            liveCableId = id;
            if (id) {
              livePlacementId = undefined;
              liveTab = 'cables';
            }
            view.rerender(makeTree());
          }}
        />
        <DesignInspector
          lib={lib}
          design={liveDesign}
          editor={editor}
          placementId={livePlacementId}
          onSelectPlacement={(id) => {
            livePlacementId = id;
            view.rerender(makeTree());
          }}
          tab={liveTab}
          onTabChange={(t) => {
            liveTab = t;
            view.rerender(makeTree());
          }}
          cableId={liveCableId}
          onSelectCable={(id) => {
            liveCableId = id;
            view.rerender(makeTree());
          }}
          onError={() => {}}
        />
      </div>
    );

    const view = await render(makeTree());
    const { doc, container } = view;
    const portRect = (key: string) =>
      container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0]!;
    const barText = () => container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

    const sw2Port1 = portRect('p-2|qsfp28/1|');
    expect(sw2Port1.getAttribute('fill')).toBe('#cad1dc');
    act(() => {
      sw2Port1.dispatch('pointerover');
    });
    expect(barText()).toContain('SW2 qsfp28/1 · 100G QSFP28 · cabled');

    act(() => {
      sw2Port1.dispatch('pointerdown', { button: 0 });
      doc.defaultView.dispatch('pointerup');
    });
    expect(liveTab).toBe('cables');
    expect(liveCableId).toBe('c-1');
    const openCards = container.queryAll((el) => el.tagName === 'DETAILS' && el.open);
    expect(openCards).toHaveLength(1);
    expect(openCards[0]!.textContent).toContain('SW2 qsfp28/1 → SW1 qsfp28/1 · left');
    expect(barText()).toContain('SW2 qsfp28/1 is already connected');
    expect(container.queryAll((el) => el.tagName === 'polyline')).toHaveLength(0);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6')).toHaveLength(1);

    act(() => {
      portRect('p-1|qsfp28/5|').dispatch('pointerdown', { button: 0 });
      doc.defaultView.dispatch('pointerup');
    });
    expect(barText()).toContain('Cable (2 fit)');
    expect(barText()).toContain('SW2 qsfp28/1 is already connected');

    const clearBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Clear')[0]!;
    click(clearBtn);
    liveCableId = undefined;
    liveTab = 'summary';
    liveFilter = makeFilter(['p-1'], []);
    view.rerender(makeTree());

    const sw2Port1PeerHidden = portRect('p-2|qsfp28/1|');
    expect(sw2Port1PeerHidden.getAttribute('fill')).toBe('#cad1dc');
    act(() => {
      sw2Port1PeerHidden.dispatch('pointerover');
    });
    expect(barText()).toContain('SW2 qsfp28/1 · 100G QSFP28 · cabled');

    act(() => {
      sw2Port1PeerHidden.dispatch('pointerdown', { button: 0 });
      doc.defaultView.dispatch('pointerup');
    });
    expect(liveTab).toBe('cables');
    expect(liveCableId).toBe('c-1');
    expect(container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!.textContent).toContain(
      'SW2 qsfp28/1 → SW1 qsfp28/1 · left',
    );

    liveFilter = makeFilter(['p-1', 'p-2'], []);
    view.rerender(makeTree());
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'p-3|qsfp28/1|')).toHaveLength(1);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6')).toHaveLength(0);

    const exampleProject = await loadExampleProject();
    const exampleLib = library(exampleProject);
    const t0Rack = exampleProject.rackDesigns.find((d) => d.abbr === 'T0')!;
    const pduA = t0Rack.placements.find((p) => p.label === 'PDU-A')!;
    view.rerender(
      <CablingView
        lib={exampleLib}
        design={t0Rack}
        editor={noopEditor}
        filter={makeFilter([], ['cat6a'])}
        onSelectCable={() => {}}
      />,
    );
    const pduMgmtRect = portRect(`${pduA.id}|mgmt/1|`);
    expect(pduMgmtRect.getAttribute('fill')).toBe('#b0d2fd');
    act(() => {
      pduMgmtRect.dispatch('pointerover');
    });
    expect(barText()).toContain('PDU-A mgmt/1 · 1G RJ45 · cabled');
  });

  it('expands Port: any conversion trunks, reversed breakouts, Repeat > 1 stacks, cross-rack reservations, filters, and over-length / over-capacity diagnostics', () => {
    const frame48 = rackFrame({ id: 'rack-48', units: 48 });
    const conversion4x6: CableMedia = {
      ...newCable('conv-4xmpo12-6xmpo8-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF conversion trunk (48F)',
      type: 'fiber-sm',
      mapping: 'straight',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const breakout4x100: CableMedia = {
      ...newCable('brk-400g-4x100g-aec'),
      name: '400G QSFP-DD to 4x100G QSFP28 AEC',
      type: 'aec',
      speedGbps: 400,
      maxLengthM: 5,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 4, connector: 'QSFP28' },
      },
    };
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 16,
          speedGbps: 800,
          lanes: 8,
        }),
      ],
    });
    const fiberHousing = device({
      id: 'fiber-housing',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 16,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const qsfpddSwitch = device({
      id: 'sw-qdd',
      ports: [
        portGroup({
          id: 'qsfpdd',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 400,
          lanes: 8,
          breakoutModes: ['1x400G', '4x100G'],
        }),
      ],
    });
    const qsfp28Tray = device({
      id: 'compute-tray-4x100g-qsfp28',
      category: 'server',
      repeatable: true,
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    });

    const lib = library({
      devices: [osfpSwitch, fiberHousing, qsfpddSwitch, qsfp28Tray],
      racks: [frame42, frame48],
      cableMedia: [conversion4x6, breakout4x100],
    });

    let convDesign = rackDesign({
      id: 'd-conv',
      templateId: frame42.id,
      placements: [
        newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
    });
    convDesign = {
      ...convDesign,
      crossRack: toggleCrossRack(
        convDesign,
        [
          { placementId: 'sw1', portRef: 'osfp/1' },
          { placementId: 'sw1', portRef: 'osfp/2' },
        ],
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-conv-2',
          mediaId: conversion4x6.id,
          route: 'left',
          quantity: 2,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
        },
      ],
    };

    expect(designIssues(lib, convDesign).count).toBe(0);
    const convLayout = computeCablingLayout(lib, convDesign, ['front', 'rear']);
    expect(convLayout.lines).toHaveLength(16);
    expect(convLayout.lines.every((l) => l.runId === 'c-conv-2')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/1|1')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/2|1')).toBe(true);
    expect(convLayout.used.has('sw1|osfp/1|1')).toBe(false);
    expect(convLayout.used.has('sw1|osfp/2|1')).toBe(false);
    for (let i = 3; i <= 10; i++) {
      expect(convLayout.used.get(`sw1|osfp/${i}|1`)).toBe('c-conv-2');
    }
    for (let i = 1; i <= 12; i++) {
      expect(convLayout.used.get(`pp1|fc1/${i}|1`)).toBe('c-conv-2');
    }

    const filteredLayout = computeCablingLayout(lib, convDesign, ['front', 'rear'], makeFilter([], [conversion4x6.id]));
    expect(filteredLayout.lines).toHaveLength(0);
    expect(filteredLayout.used.get('sw1|osfp/3|1')).toBe('c-conv-2');
    const filteredMarkup = renderToStaticMarkup(
      <CablingView
        lib={lib}
        design={convDesign}
        editor={noopEditor}
        filter={makeFilter([], [conversion4x6.id])}
        onSelectCable={() => {}}
      />,
    );
    expect(filteredMarkup.match(/<polyline\b/g) ?? []).toHaveLength(0);

    const brkRun: CableRun = {
      id: 'c-brk',
      mediaId: breakout4x100.id,
      route: 'right',
      quantity: 2,
      from: [{ placementId: 'srv1', portRef: '' }],
      to: [{ placementId: 'sw1', portRef: '' }],
    };
    const brkDesign = rackDesign({
      id: 'd-brk',
      templateId: frame48.id,
      placements: [
        { ...newPlacement('srv1', qsfp28Tray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 2 },
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { mode: '4x100G', reach: 'AEC' },
            'qsfpdd/2': { mode: '4x100G', reach: 'AEC' },
            'qsfpdd/3': { mode: '4x100G', reach: 'AEC' },
          },
        },
      ],
      cables: [brkRun],
    });

    const brkLayout = computeCablingLayout(lib, brkDesign, ['front']);
    expect(brkLayout.lines).toHaveLength(8);
    expect(usedConnectors(brkDesign, lib).get('srv1|nic/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('srv1@2|nic/4|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/2|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).has('sw1|qsfpdd/3|')).toBe(false);

    expect(
      planCable(
        lib,
        brkDesign,
        [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
        [1, 2, 3, 4].map((i) => ({ placementId: 'srv1', portRef: `nic/${i}` })),
        breakout4x100.id,
        'left',
      ).error,
    ).toBe('qsfpdd/1 is already connected');
    expect(toggleCrossRack(brkDesign, [{ placementId: 'srv1@2', portRef: 'nic/2' }], lib).error).toBe(
      'nic/2 has an in-rack cable',
    );
    expect(toggleCrossRack(brkDesign, [{ placementId: 'sw1', portRef: 'qsfpdd/3' }], lib).error).toBeUndefined();

    const overLenLayout = computeCablingLayout(lib, { ...brkDesign, cables: [{ ...brkRun, lengthM: 8 }] }, ['front']);
    expect(overLenLayout.lines).toHaveLength(8);
    expect(overLenLayout.runColor.get('c-brk')).toBe(paint.danger);

    const overCapLayout = computeCablingLayout(lib, { ...brkDesign, cables: [{ ...brkRun, quantity: 10 }] }, ['front']);
    expect(overCapLayout.lines).toHaveLength(0);
    expect(overCapLayout.used.size).toBe(0);
  });

  it('routes 8 ordered lines for forward, reversed, and direct routeCablingLines straight 4x6 conversion trunks', () => {
    const trunk: CableMedia = {
      ...newCable('mpo12-4x-to-mpo8-6x-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
      type: 'fiber-sm',
      fiberCount: 48,
      mapping: 'straight',
      polarity: 'B',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const fiberHousing = device({
      id: 'fiber-housing',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 8,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const lib = library({ devices: [osfpSwitch, fiberHousing], racks: [frame42], cableMedia: [trunk] });

    const design = rackDesign({
      id: 'd-conv',
      abbr: 'CNV',
      templateId: frame42.id,
      placements: [
        newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
    });

    const swPorts: CableEndpoint[] = [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` }));
    const ppPorts: CableEndpoint[] = [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` }));

    const plan = planCable(lib, design, swPorts, ppPorts, trunk.id, 'left');
    expect(plan.error).toBeUndefined();
    expect(plan.runs).toHaveLength(1);

    const forwardDesign: RackDesign = { ...design, cables: [{ ...plan.runs[0]!, id: 'c-fwd' }] };
    expect(designIssues(lib, forwardDesign).count).toBe(0);

    const cabLayout = computeCablingLayout(lib, forwardDesign, ['front', 'rear']);
    expect(cabLayout.lines).toHaveLength(8);
    expect(cabLayout.lines.map((l) => [l.a.portRef, l.b.portRef])).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
      ['osfp/3', 'fc1/4'],
      ['osfp/3', 'fc1/5'],
      ['osfp/4', 'fc1/5'],
      ['osfp/4', 'fc1/6'],
    ]);

    const cablingSvg = renderToStaticMarkup(
      <CablingView lib={lib} design={forwardDesign} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(cablingSvg.match(/<polyline\b/g) ?? []).toHaveLength(8);

    const focusedSvg = renderToStaticMarkup(
      <CablingView
        lib={lib}
        design={forwardDesign}
        editor={noopEditor}
        selectedCableId="c-fwd"
        onSelectCable={() => {}}
      />,
    );
    expect(focusedSvg.match(/<polyline\b/g) ?? []).toHaveLength(16);

    const reversedRun: CableRun = {
      id: 'c-rev',
      mediaId: trunk.id,
      route: 'left',
      quantity: 1,
      from: ppPorts,
      to: swPorts,
    };
    const reversedDesign: RackDesign = { ...design, cables: [reversedRun] };
    expect(designIssues(lib, reversedDesign).count).toBe(0);
    expect(cableRunEndOrientation(lib, reversedDesign, reversedRun)).toEqual({ fromSide: 'b', toSide: 'a' });

    const revCabLayout = computeCablingLayout(lib, reversedDesign, ['front', 'rear']);
    expect(revCabLayout.lines.map((l) => [l.a.portRef, l.b.portRef])).toEqual([
      ['fc1/1', 'osfp/1'],
      ['fc1/2', 'osfp/1'],
      ['fc1/2', 'osfp/2'],
      ['fc1/3', 'osfp/2'],
      ['fc1/4', 'osfp/3'],
      ['fc1/5', 'osfp/3'],
      ['fc1/5', 'osfp/4'],
      ['fc1/6', 'osfp/4'],
    ]);

    const anchors = new Map<string, LegAnchor>();
    for (const ep of [...swPorts, ...ppPorts]) {
      anchors.set(`${ep.placementId}|${ep.portRef}`, { x: 100, y: 40, gapAbove: 20, gapBelow: 60, face: 'front' });
    }
    const directLines = routeCablingLines(
      forwardDesign.cables,
      anchors,
      (e) => `${e.placementId}|${e.portRef}`,
      { front: { left: 0, right: 300, width: 80 }, rear: { left: 400, right: 700, width: 80 } },
      10,
      () => false,
    );
    expect(directLines).toHaveLength(8);
  });
});
