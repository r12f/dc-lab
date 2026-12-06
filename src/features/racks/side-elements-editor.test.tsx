import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { bomTreeToCsv } from '../../domain/bom/csv';
import { buildRackBomTree } from '../../domain/bom/rack-bom-tree';
import { uniqueName } from '../../domain/ids';
import { newSideElement } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { library, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { clickButton, render, setCheckbox, setSelectValue } from '../../test/ui';
import { SideElementsEditor } from './side-elements-editor';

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
