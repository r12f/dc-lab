import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RackTemplate } from '../../domain/rack/types';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { click, clickButton, render, setCheckbox, setInputValue, setSelectValue } from '../../test/ui';
import { SideElementsEditor } from './side-elements-editor';
import { BUILTIN_CATALOG } from '../../catalog';
import { bomTreeToCsv } from '../../domain/bom/csv';
import { buildRackBomTree } from '../../domain/bom/rack-bom-tree';
import { uniqueName } from '../../domain/ids';
import { newSideElement } from '../../domain/rack/side-elements';
import type { FakeElement } from '../../test/dom';

describe('SideElementsEditor slot management', () => {
  const baseRack = rackFrame({
    id: 'rack-48',
    units: 48,
    sideElements: [
      {
        id: 'sidepod-l',
        name: 'Sidepod L',
        side: 'left',
        widthMm: 300,
        depthMm: 1000,
        slots: [{ position: 35, units: 2 }],
        weightKg: 40,
        faces: 'both',
      },
    ],
  });

  it('adds, edits, marks out-of-rack, and removes side slots in place', async () => {
    let latest: RackTemplate = structuredClone(baseRack);
    function Harness() {
      const [rack, setRack] = useState(latest);
      return (
        <SideElementsEditor
          rack={rack}
          onChange={(next) => {
            latest = next;
            setRack(next);
          }}
          selectedId="sidepod-l"
          onSelect={() => {}}
        />
      );
    }

    const { container } = await render(<Harness />);
    const byAria = (label: string) => container.queryAll((el) => el.getAttribute('aria-label') === label)[0]!;

    clickButton(container, '+ Slot');
    expect(latest.sideElements[0]!.slots).toEqual([
      { position: 35, units: 2 },
      { position: 48, units: 1 },
    ]);

    const commitNumber = (label: string, value: string) => {
      const input = byAria(label);
      setInputValue(input, value);
      act(() => input.blur());
    };

    commitNumber('Slot 2 bottom RU', '47');
    commitNumber('Slot 2 height', '2');
    expect(latest.sideElements[0]!.slots).toEqual([
      { position: 35, units: 2 },
      { position: 47, units: 2 },
    ]);

    commitNumber('Slot 2 height', '3');
    expect(latest.sideElements[0]!.slots[1]).toEqual({ position: 47, units: 3 });
    expect(container.textContent).toContain('⚠ RU 47–49');

    click(byAria('Remove slot 1'));
    expect(latest.sideElements[0]!.slots).toEqual([{ position: 47, units: 3 }]);
  });

  it('renders each slot with its unit range, inputs, warning, and remove button', () => {
    const rackWithOverflow: RackTemplate = {
      ...baseRack,
      sideElements: [{ ...baseRack.sideElements[0]!, slots: [{ position: 35, units: 2 }, { position: 47, units: 4 }] }],
    };
    const html = renderToStaticMarkup(
      <SideElementsEditor rack={rackWithOverflow} onChange={() => {}} selectedId="sidepod-l" onSelect={() => {}} />,
    );
    expect(html).toContain('Slots (2)');
    expect(html).toContain('RU 35–36');
    expect(html).toContain('aria-label="Slot 1 bottom RU"');
    expect(html).toContain('aria-label="Slot 2 height"');
    expect(html).toContain('aria-label="Remove slot 2"');
    expect(html).toContain('⚠ RU 47–50');
    expect(html).toContain('+ Slot');
  });
});

describe('SideElementsEditor', () => {
  it('keeps category checkboxes mounted on unchecking the sole category, assigns unique Sidepod names, and syncs selectedId on details toggle', async () => {
    expect(uniqueName('Sidepod L', [])).toBe('Sidepod L');
    expect(uniqueName('Sidepod L', ['Sidepod L'])).toBe('Sidepod L 2');
    expect(uniqueName('Sidepod L', ['Sidepod L', 'Sidepod L 2'])).toBe('Sidepod L 3');
    expect(newSideElement('sidepod-left-2', 'sidepod', 'left', { depthMm: 1200, units: 48 }, ['PDU bay L', 'Sidepod L']).name).toBe('Sidepod L 2');

    const baseNetRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const initRack = rackFrame({ ...structuredClone(baseNetRack), id: 'network-42ru-copy', name: 'Network Rack 42RU (copy)' });

    let latestRack: RackTemplate = initRack;
    let latestSelectedId: string | undefined = 'pdu-bay-l';

    function EditorHarness() {
      const [rackState, setRackState] = useState<RackTemplate>(initRack);
      const [selId, setSelId] = useState<string | undefined>('pdu-bay-l');
      latestRack = rackState;
      latestSelectedId = selId;
      return (
        <SideElementsEditor
          rack={rackState}
          onChange={(next) => {
            latestRack = next;
            setRackState(next);
          }}
          selectedId={selId}
          onSelect={(nextId) => {
            latestSelectedId = nextId;
            setSelId(nextId);
          }}
        />
      );
    }

    const view = await render(<EditorHarness />);
    const getDetailsCards = () => view.container.queryAll((el) => el.tagName === 'DETAILS');
    const firstDetails = () => getDetailsCards()[0]!;
    const getAcceptsSelect = (detailsEl: FakeElement) =>
      detailsEl.queryAll((el) => el.tagName === 'LABEL' && el.textContent.startsWith('Accepts'))[0]!.querySelector('select')!;
    const getCategoryCheckboxes = (detailsEl: FakeElement) =>
      detailsEl.queryAll((el) => el.className === 'check-grid')[0]?.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox') ?? [];

    expect(getAcceptsSelect(firstDetails()).value).toBe('some');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(17);

    const checkboxByLabel = (label: string) =>
      firstDetails().queryAll((el) => el.tagName === 'LABEL' && el.className === 'check' && el.textContent.trim() === label)[0]!.querySelector('input')!;

    const pduCheckbox = checkboxByLabel('PDU');
    expect(pduCheckbox.checked).toBe(true);
    setCheckbox(pduCheckbox, false);
    expect(latestRack.sideElements.find((e) => e.id === 'pdu-bay-l')!.accepts).toEqual([]);
    expect(getAcceptsSelect(firstDetails()).value).toBe('some');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(17);

    setCheckbox(checkboxByLabel('Patch / Fiber Housing'), true);
    expect(latestRack.sideElements.find((e) => e.id === 'pdu-bay-l')!.accepts).toEqual(['patch-panel']);

    setSelectValue(getAcceptsSelect(firstDetails()), 'none');
    expect(getAcceptsSelect(firstDetails()).value).toBe('none');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(0);

    clickButton(view.container, '+ Left');
    clickButton(view.container, '+ Left');
    expect(latestRack.sideElements.filter((e) => e.side === 'left').map((e) => e.name)).toEqual([
      'PDU bay L',
      'Sidepod L',
      'Sidepod L 2',
    ]);

    const lib = library({ racks: [latestRack] });
    const csv = bomTreeToCsv(buildRackBomTree(lib, rackDesign({ id: 'd-csv', templateId: latestRack.id }))!);
    expect(csv).toContain('1,Sidepod L,,,,,,,');
    expect(csv).toContain('1,Sidepod L 2,,,,,,,');
    expect(csv.match(/^1,Sidepod L,,,,,,,$/gm)).toHaveLength(1);

    const openDetails = getDetailsCards().find((d) => d.open)!;
    expect(latestSelectedId).toBe('sidepod-left-2');
    act(() => {
      openDetails.open = false;
      openDetails.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBeUndefined();

    const d0 = getDetailsCards()[0]!;
    const dRight = getDetailsCards()[getDetailsCards().length - 1]!;
    act(() => {
      d0.open = true;
      d0.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-l');
    act(() => {
      dRight.open = true;
      dRight.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-r');
    act(() => {
      d0.open = false;
      d0.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-r');
  });
});
