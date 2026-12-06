import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles, duplicateRacks } from '../../domain/layout/assign';
import { duplicateElements } from '../../domain/layout/duplicate';
import { newAisle, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { moveAssignments, relabelAssignment, updateRows } from '../../domain/layout/move';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, project, rackDesign, rackFrame } from '../../test/builders';
import { renderModule, setInputValue } from '../../test/ui';
import { TilePanel } from './tile-panel';
import type { LayoutEditor } from './use-layout-editor';

describe('TilePanel sidecar serves display', () => {
  it('shows isolated serves and supply load for a duplicated power sidecar without cross-row leakage', () => {
    const powerShelf = device({
      id: 'ps-110',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 6_200, maxW: 7_400 },
      psus: undefined,
    });
    const powerFrame = rackFrame({ id: 'pwr-48', kind: 'power', units: 48 });
    const itFrame = rackFrame({ id: 'it-48', units: 48, maxPowerW: 140_000 });
    const lib = library({ devices: [powerShelf, gpuTray], racks: [powerFrame, itFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const powerRack = rackDesign({
      id: 'pwr-rack',
      name: 'Power Rack',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf.id, 'Power Shelf 1', rackAt(1))],
    });
    const computeRack = rackDesign({
      id: 'cmp-rack',
      name: 'Compute Rack',
      templateId: itFrame.id,
      abbr: 'CMP',
      placements: Array.from({ length: 8 }, (_, idx) =>
        newPlacement(`gpu-${idx + 1}`, gpuTray.id, `GPU ${idx + 1}`, rackAt(idx + 1)),
      ),
    });
    const designs = (id: string) => (id === powerRack.id ? powerRack : id === computeRack.id ? computeRack : undefined);

    let l: DcLayout = withColo(newLayout('hall-1', 'Hall 1'), {
      rows: [
        { ...newRow('row1', 'Row 1'), tileCount: 2 },
        { ...newRow('row2', 'Row 2'), tileCount: 1 },
      ],
      sequence: ['row1', 'row2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }], 'pwr-rack').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 1 }, { rowId: 'row2', tile: 0 }], 'cmp-rack').layout;
    const [r1Pwr, r1Cmp, r2Cmp] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1Pwr!.id ? { ...a, serves: [r1Cmp!.id, r2Cmp!.id] } : a)),
    };

    const dup = duplicateElements(l, 'row', ['row1']);
    const [r3Pwr] = dup.layout.assignments.filter((a) => a.rowId === dup.ids[0]);
    const noopEditor = { relabel: () => {}, setServes: () => {} } as unknown as LayoutEditor;
    const html = renderToStaticMarkup(
      createElement(TilePanel, {
        lib,
        designs,
        layout: dup.layout,
        editor: noopEditor,
        selection: { kind: 'assignment', ids: [r3Pwr!.id] },
        onSelect: () => {},
      }),
    );

    expect(html).toContain('Serves (power)');
    expect(html).toContain('1 IT rack');
    expect(html).toContain('Group supply 109.8 kW vs IT max 59.2 kW');
    expect(html).not.toContain('Group (2 racks)');
    expect(html).toMatch(/checked=""[^>]*>\s*C01-Row3-02 · Row 3/);
    expect(html).not.toMatch(/checked=""[^>]*>\s*C01-Row2-01 · Row 2/);
  });

  it('renders distinct Serves checkbox labels when rows and racks are deduplicated', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const cdu = device({ id: 'cdu-1', category: 'cdu', cooling: { capacityKw: 110, pumpW: 500 } });
    const itFrame = rackFrame({ id: 'net-42', units: 42 });
    const cduFrame = rackFrame({ id: 'cdu-sidecar', kind: 'cdu', units: 48 });
    const lib = library({ devices: [sw, cdu], racks: [itFrame, cduFrame] });

    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: itFrame.id,
      abbr: 'LF',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu1', cdu.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === 'leaf-rack' ? leafRack : id === 'cdu-sidecar' ? cduSidecar : undefined);

    let l: DcLayout = withColo(newLayout('dc-1', 'Hall 1'), {
      rows: [{ ...newRow('row-1', 'Row 1'), tileCount: 6 }, { ...newRow('row-2', 'Row 2'), tileCount: 6 }],
      aisles: [newAisle('aisle-1')],
      sequence: ['row-1', 'aisle-1', 'row-2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 1 }], 'cdu-sidecar').layout;
    const cduId = l.assignments[0]!.id;
    const t3 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 2 }], 'leaf-rack');
    l = assignTiles(lib, designs, t3.layout, [{ rowId: 'row-2', tile: 0 }], 'leaf-rack').layout;
    l = relabelAssignment(l, t3.ids[0]!, 'C01-Row1-01');
    const t1 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 0 }], 'leaf-rack');
    const t5 = assignTiles(lib, designs, t1.layout, [{ rowId: 'row-1', tile: 4 }], 'leaf-rack');
    l = relabelAssignment(t5.layout, t5.ids[0]!, 'C01-Row1-04');
    const dup = duplicateRacks(lib, designs, l, [t1.ids[0]!]);
    l = moveAssignments(lib, designs, dup.layout, [dup.ids[0]!], 0, 2).layout;
    l = updateRows(l, ['row-2'], { name: 'Row1' });

    const noopEditor = { relabel: () => {}, setServes: () => {} } as unknown as LayoutEditor;
    const html = renderToStaticMarkup(
      createElement(TilePanel, {
        lib,
        designs,
        layout: l,
        editor: noopEditor,
        selection: { kind: 'assignment', ids: [cduId] },
        onSelect: () => {},
      }),
    );
    const checkboxLabels = [...html.matchAll(/<input type="checkbox"[^>]*\/>\s*([^<]+)<\/label>/g)].map((m) =>
      m[1]!.trim(),
    );
    expect(new Set(checkboxLabels).size).toBe(checkboxLabels.length);
    expect(checkboxLabels).toEqual([
      'C01-Row1-01 · Row 1',
      'C01-Row1-01 3 · Row1',
      'C01-Row1-01 2 · Row 1',
      'C01-Row1-04 · Row 1',
      'C01-Row1-06 · Row 1',
    ]);
  });

  it('validates live Rack label drafts, shows inline errors on blank or duplicate labels, and reverts on blur', async () => {
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const leaf = rackDesign({ id: 'leaf', name: 'Leaf Rack', templateId: frame.id, abbr: 'LF' });
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);
    const lib = library({ racks: [frame] });

    let initialLayout: DcLayout = withColo(newLayout('dc-ui', 'UI Test'), {
      rows: [newRow('row-1', 'Row 1'), newRow('row-2', 'Row B')],
      sequence: ['row-1', 'row-2'],
    });
    initialLayout = assignTiles(
      lib,
      designs,
      initialLayout,
      [
        { rowId: 'row-1', tile: 0 },
        { rowId: 'row-2', tile: 0 },
      ],
      'leaf',
    ).layout;

    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const layout = useAppStore((s) => s.project.layouts[0]!);
          const editor = {
            relabel: (id: string, label: string) => {
              useAppStore.getState().update('layouts', layout.id, (l) => relabelAssignment(l, id, label));
            },
          } as unknown as LayoutEditor;
          return (
            <TilePanel
              lib={lib}
              designs={designs}
              layout={layout}
              editor={editor}
              selection={{ kind: 'assignment', ids: [layout.assignments[1]!.id] }}
              onSelect={() => {}}
            />
          );
        }
        return <Harness />;
      },
      { project: project({ racks: [frame], rackDesigns: [leaf], layouts: [initialLayout] }) },
    );

    const rackInput = container.querySelectorAll('INPUT')[0]!;
    expect(rackInput.value).toBe('C01-RowB-01');

    act(() => {
      rackInput.focus();
    });
    setInputValue(rackInput, '');
    expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Rack label cannot be empty');
    expect(getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');

    setInputValue(rackInput, 'C01-Row1-01');
    expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain(
      'Rack label "C01-Row1-01" is already used',
    );
    expect(getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');

    act(() => {
      rackInput.blur();
    });
    expect(rackInput.value).toBe('C01-RowB-01');
    expect(container.querySelectorAll('.error')).toHaveLength(0);
  });
});
