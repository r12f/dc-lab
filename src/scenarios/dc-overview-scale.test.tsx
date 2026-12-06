import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { Library } from '../domain/library/library';
import { parseVirtual } from '../domain/topo/virtual';
import { LayoutModule } from '../features/layout/layout-module';
import { useTraces } from '../state/traces';
import { loadExampleProject } from '../test/examples';
import { cleanup, click, clickButton, renderModule } from '../test/ui';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTraces.getState().clear();
});

describe('DC overview multi-colo duplication at 32-colo 20,992-rack scale', () => {
  it('duplicates 1 and 6 colos interactively via inspector and toolbar within the main-thread budget', async () => {
    const project = await loadExampleProject();
    const lib = new Library(
      BUILTIN_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const topo = project.topologies.find((t) => t.id === 'rail-32plane-512su-8x100g') ?? project.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const synth = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: project.rackDesigns,
      lib,
      layoutId: 'rail-32',
      layoutName: virtual.name || topo.id,
      dcSpec: { ...virtual.dc, coloRows: 4, coloColumns: 8, coloPowerKw: 30_000 },
    });
    const c1Racks = synth.coloSummaries[0]!.rackCount;
    const sixColoRacks = synth.coloSummaries.slice(0, 6).reduce((acc, s) => acc + s.rackCount, 0);
    const expectedDup6Racks = 20_992 + sixColoRacks;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, getState } = await renderModule(<LayoutModule />, {
      project: { ...project, layouts: [synth.layout] },
      tab: 'layout',
      selected: { layout: synth.layout.id },
    });

    expect(container.queryAll((el) => el.getAttribute('data-colo-id') !== null)).toHaveLength(32);

    const dcSvg = container.querySelector('[data-dc-plan]')!;
    act(() => {
      container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0 });
      dcSvg.dispatch('pointerup', { button: 0 });
    });

    const inspectorDupBtn = container
      .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Duplicate')
      .at(-1)!;
    const tDup1 = performance.now();
    click(inspectorDupBtn);
    expect(performance.now() - tDup1).toBeLessThan(1200);
    expect(getState().project.layouts[0]!.colos).toHaveLength(33);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_992 + c1Racks);

    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos).toHaveLength(32);

    act(() => {
      container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0 });
      dcSvg.dispatch('pointerup', { button: 0 });
    });
    for (let i = 2; i <= 6; i++) {
      act(() => {
        container.querySelector(`[data-colo-id="colo-${i}"]`)!.dispatch('pointerdown', { button: 0, shiftKey: true });
        dcSvg.dispatch('pointerup', { button: 0, shiftKey: true });
      });
    }

    const tDup6 = performance.now();
    clickButton(container, 'Duplicate (6)');
    expect(performance.now() - tDup6).toBeLessThan(1500);
    expect(getState().project.layouts[0]!.colos).toHaveLength(38);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(expectedDup6Racks);
    expect(container.queryAll((el) => el.getAttribute('data-colo-id') !== null)).toHaveLength(38);
    expect(container.textContent).toContain(String(expectedDup6Racks));

    clickButton(container, 'Undo');
    expect(getState().project.layouts[0]!.colos).toHaveLength(32);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_992);
    expect(errSpy).not.toHaveBeenCalled();
  }, 20_000);
});
