import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { assignTiles } from '../../domain/layout/assign';
import { newFacility, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { updateRows } from '../../domain/layout/move';
import type { DcLayout, Facility } from '../../domain/layout/types';
import { library, project, rackDesign, rackFrame } from '../../test/builders';
import { renderModule, setInputValue } from '../../test/ui';
import { ElementPanel } from './element-panel';
import { FacilityLinksForm } from './feeds-form';
import type { LayoutEditor } from './use-layout-editor';

const noopEditor = {} as unknown as LayoutEditor;

describe('ElementPanel', () => {
  it('hides Serves hot aisles, Feeds rows, and item selectors on Other facilities', () => {
    const lib = library();
    const otherFac: Facility = {
      ...newFacility('f-other', 'other', 0, 0),
      name: 'Storage Zone',
      aisleIds: ['h1'],
      rowIds: ['r1'],
    };
    const layout = withColo(newLayout('dc-1', 'New DC layout'), {
      rows: [{ id: 'r1', name: 'Row 1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
      aisles: [{ id: 'h1', kind: 'hot', widthMm: 1200 }],
      sequence: ['h1', 'r1'],
      facilities: [otherFac],
    });

    const panelHtml = renderToStaticMarkup(
      <ElementPanel
        lib={lib}
        designs={() => undefined}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'facility', ids: ['f-other'] }}
        onSelect={() => {}}
      />,
    );
    expect(panelHtml).not.toContain('Serves hot aisles');
    expect(panelHtml).not.toContain('Feeds rows');
    expect(panelHtml).not.toContain('DC PDU item');
    expect(panelHtml).not.toContain('Cooling item');

    const linksHtml = renderToStaticMarkup(
      <FacilityLinksForm lib={lib} designs={() => undefined} layout={layout} facility={otherFac} editor={noopEditor} />,
    );
    expect(linksHtml).toBe('');
  });

  it('validates live Row name drafts in RowForm, shows inline errors on blank or duplicate names, and reverts on blur', async () => {
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const leaf = rackDesign({ id: 'leaf', name: 'Leaf Rack', templateId: frame.id, abbr: 'LF' });
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);
    const lib = library({ racks: [frame] });

    let initialLayout: DcLayout = withColo(newLayout('dc-ui', 'UI Test'), {
      rows: [newRow('row-1', 'Row 1'), newRow('row-2', 'Row 2')],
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
            ...noopEditor,
            updateElements: (list: string, ids: string[], patch: Record<string, unknown>) => {
              if (list === 'rows') {
                useAppStore.getState().update('layouts', layout.id, (l) => updateRows(l, ids, patch));
              }
            },
          } as LayoutEditor;
          return (
            <ElementPanel
              lib={lib}
              designs={designs}
              layout={layout}
              editor={editor}
              selection={{ kind: 'row', ids: ['row-2'] }}
              onSelect={() => {}}
            />
          );
        }
        return <Harness />;
      },
      { project: project({ racks: [frame], rackDesigns: [leaf], layouts: [initialLayout] }) },
    );

    const rowNameInput = container.querySelectorAll('INPUT')[0]!;
    expect(rowNameInput.value).toBe('Row 2');

    act(() => {
      rowNameInput.focus();
    });
    setInputValue(rowNameInput, '');
    expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Row name cannot be empty');
    expect(getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row 2');
    expect(getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-Row2-01');

    setInputValue(rowNameInput, 'Row 1');
    expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Row name "Row 1" is already used');
    expect(getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row 2');

    act(() => {
      rowNameInput.blur();
    });
    expect(rowNameInput.value).toBe('Row 2');
    expect(container.querySelectorAll('.error')).toHaveLength(0);

    act(() => {
      rowNameInput.focus();
    });
    setInputValue(rowNameInput, '');
    setInputValue(rowNameInput, 'Row B');
    act(() => {
      rowNameInput.blur();
    });
    expect(getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row B');
    expect(getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');
  });
});
