import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { TopBar } from '../app/top-bar';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import { newLayout, withColo } from '../domain/layout/factory';
import type { DcLayout } from '../domain/layout/types';
import { serializeProject } from '../domain/project/serializer';
import { LayoutModule } from '../features/layout/layout-module';
import { projectFiles } from '../io/gateway';
import { useTraces } from '../state/traces';
import { device, portGroup, project, rackDesign } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { cleanup, click, clickButton, renderModule } from '../test/ui';

const origGatewayOpenFile = projectFiles.openFile;

afterEach(() => {
  cleanup();
  projectFiles.openFile = origGatewayOpenFile;
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
});

const qsfpddSwitch = device({
  id: 'sw-qsfpdd',
  name: 'QSFP-DD Switch',
  category: 'switch',
  ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
});

function buildSwitchRackDesign(id: string, name: string, abbr: string): RackDesign {
  return rackDesign({
    id,
    name,
    abbr,
    templateId: 'network-42ru-600',
    placements: [newPlacement('sw-1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
    crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
  });
}

function buildWiredLayout(id: string, name: string): DcLayout {
  return {
    ...withColo(newLayout(id, name), {
      rows: [
        {
          id: 'row-1',
          name: 'Row 1',
          tileCount: 12,
          tileWidthMm: 600,
          tileDepthMm: 1200,
          powerBudgetKw: 400,
          frontFacing: 'west',
        },
      ],
      sequence: ['row-1'],
    }),
    assignments: [
      { id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
      { id: 'r-2', rowId: 'row-1', startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
    ],
    crossCables: [
      {
        id: 'xc-1',
        mediaId: 'dac-400g-qsfpdd',
        from: [{ assignmentId: 'r', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        to: [{ assignmentId: 'r-2', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      },
    ],
  };
}

function selectRackOnPlan(container: FakeElement, label: string): void {
  const zoomBtn = container.querySelector('.zoom-level');
  if (zoomBtn && zoomBtn.textContent.trim() !== '100%') {
    click(zoomBtn);
  }
  const rackTile = container.queryAll((el) => el.tagName === 'text' && el.textContent === label)[0]!;
  expect(rackTile, `Expected rack tile "${label}"`).toBeDefined();
  const svg = rackTile.closest('svg')!;
  act(() => {
    rackTile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
  });
  act(() => {
    svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
  });
}

function getCanvasTitle(container: FakeElement): string | undefined {
  return container.querySelector('.canvas-toolbar')?.querySelector('h2')?.textContent;
}

function getSidebarTraceNames(container: FakeElement): string[] {
  const palette = container.queryAll((el) => el.classList.contains('palette'))[0];
  if (!palette) return [];
  return palette
    .queryAll((el) => el.classList.contains('palette-item'))
    .map((item) => item.queryAll((c) => c.classList.contains('sidebar-item-name'))[0]?.textContent ?? '');
}

describe('DC Layout traces and A/B side lifecycle across TopBar New and Open', () => {
  it('clears stale Traces, active trace view, block offsets, and A/B rack selections on TopBar New -> + New DC layout', async () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const wiredLayout = buildWiredLayout('dc-layout', 'New DC layout');

    const view = await renderModule(
      <>
        <TopBar />
        <LayoutModule />
      </>,
      {
        project: project({ devices: [qsfpddSwitch], rackDesigns: [torRack, leafRack], layouts: [wiredLayout] }),
        tab: 'layout',
        selected: { layout: 'dc-layout' },
      },
    );
    const { container, getState } = view;

    clickButton(container, 'Tracing');
    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    clickButton(container, '⌖ Trace');

    expect(useTraces.getState().traces).toHaveLength(1);
    expect(useTraces.getState().openId).toBe('trace');
    act(() => {
      useTraces.getState().setOffset('trace', 'rack:r', { dx: 40, dy: 20 });
    });
    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');

    const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
    click(topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0]!);

    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(useTraces.getState().offsets).toEqual({});

    clickButton(container, '+ New');
    expect(getState().selected.layout).toBe('dc-layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout');

    clickButton(container, 'Tracing');
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(container.textContent).toContain('No traces yet: set A (and B) in the right panel and press Trace.');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');

    act(() => {
      getState().upsert('devices', qsfpddSwitch);
      getState().upsert('rackDesigns', torRack);
      getState().update('layouts', 'dc-layout', (l) => ({
        ...withColo(l, { rows: wiredLayout.colos[0]!.rows, sequence: ['row-1'] }),
        assignments: [{ id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'Row1-01' }],
      }));
    });
    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0]!;
    expect(traceBtn.disabled).toBe(true);
    const sideHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(sideHeads.every((t) => t.includes('not set'))).toBe(true);
  });

  it('clears stale Traces and A/B selections on TopBar Open of another project sharing layout ID "dc-layout"', async () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const wiredLayout = buildWiredLayout('dc-layout', 'Campus A Floor');

    const view = await renderModule(
      <>
        <TopBar />
        <LayoutModule />
      </>,
      {
        project: project({
          name: 'Campus A',
          devices: [qsfpddSwitch],
          rackDesigns: [torRack, leafRack],
          layouts: [wiredLayout],
        }),
        tab: 'layout',
        selected: { layout: 'dc-layout' },
      },
    );
    const { container, getState } = view;

    clickButton(container, 'Tracing');
    selectRackOnPlan(container, 'Row1-01');
    clickButton(container, 'Set A = Row1-01');
    clickButton(container, '⌖ Trace');
    expect(getCanvasTitle(container)).toBe('Campus A Floor — Row1-01 → all');
    expect(container.textContent).toContain('1 links traced.');

    const campusBLayout: DcLayout = {
      ...withColo(newLayout('dc-layout', 'Campus B Floor'), {
        rows: wiredLayout.colos[0]!.rows,
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'HallB-01' }],
    };
    const campusBProject = project({
      name: 'Campus B',
      devices: [qsfpddSwitch],
      rackDesigns: [torRack],
      layouts: [campusBLayout],
    });
    projectFiles.openFile = async () => ({
      ref: { name: 'campus-b.dclab.json' },
      text: serializeProject(campusBProject),
    });

    const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
    click(topbar.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!);
    await act(async () => {
      const openFileBtn = topbar.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'),
      )[0]!;
      openFileBtn.dispatch('click');
    });

    expect(getState().project.name).toBe('Campus B');
    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(getCanvasTitle(container)).toBe('Campus B Floor');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');
    expect(container.textContent).not.toContain('1 links traced.');

    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0]!;
    expect(traceBtn.disabled).toBe(true);
    const sideHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(sideHeads.every((t) => t.includes('not set'))).toBe(true);
  });
});
