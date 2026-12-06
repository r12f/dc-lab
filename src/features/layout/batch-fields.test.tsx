import { act, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { newAisle, newFacility, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import type { DcLayout } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { findByLabel, render, renderModule, setInputValue } from '../../test/ui';
import { BatchNumber } from './batch-fields';
import { LayoutInspector } from './layout-inspector';
import type { LayoutSelection } from './selection';
import { useLayoutEditor } from './use-layout-editor';

function typeField(input: FakeElement, next: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, next);
}

describe('BatchNumber field editing', () => {
  it('distinguishes unset single/shared optional Max power kW from mixed, allows Backspace clearing and replacement typing, and preserves negative tray offsets', async () => {
    const layoutInit: DcLayout = withColo(newLayout('l1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1'],
      trays: [newTray('t1', 'a1')],
      facilities: [
        newFacility('pdu-1', 'pdu', 200, 200, 'PDU 1'),
        { ...newFacility('pdu-2', 'pdu', 1600, 200, 'PDU 2'), capacityKw: 600 },
      ],
    });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;
    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
          setSelExternal = setSel;
          return (
            <LayoutInspector
              lib={lib}
              designs={() => undefined}
              layout={layout}
              editor={editor}
              selection={sel}
              onSelect={setSel}
            />
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [layoutInit] }) },
    );

    const maxPowerInput = findByLabel(container, 'Max power kW')!;
    expect(maxPowerInput.value).toBe('');
    expect(maxPowerInput.placeholder).toBe('');

    typeField(maxPowerInput, '4');
    typeField(maxPowerInput, '45');
    typeField(maxPowerInput, '450');
    expect(maxPowerInput.value).toBe('450');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBe(450);

    typeField(maxPowerInput, '45');
    typeField(maxPowerInput, '4');
    typeField(maxPowerInput, '');
    expect(maxPowerInput.value).toBe('');
    expect(maxPowerInput.placeholder).toBe('');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();

    typeField(maxPowerInput, '450');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBe(450);
    typeField(maxPowerInput, '');
    expect(maxPowerInput.value).toBe('');
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();

    act(() => {
      setSelExternal({ kind: 'facility', ids: ['pdu-1', 'pdu-2'] });
    });
    const mixedPowerInput = findByLabel(container, 'Max power kW')!;
    expect(mixedPowerInput.value).toBe('');
    expect(mixedPowerInput.placeholder).toBe('mixed');
    act(() => {
      mixedPowerInput.focus();
      mixedPowerInput.blur();
    });
    expect(getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();
    expect(getState().project.layouts[0]!.colos[0]!.facilities[1]!.capacityKw).toBe(600);

    act(() => {
      setSelExternal({ kind: 'row', ids: ['r1'] });
    });
    const budgetInput = findByLabel(container, 'Power budget kW')!;
    expect(budgetInput.value).toBe('400');
    typeField(budgetInput, '40');
    typeField(budgetInput, '4');
    typeField(budgetInput, '');
    expect(budgetInput.value).toBe('');
    typeField(budgetInput, '8');
    typeField(budgetInput, '80');
    expect(budgetInput.value).toBe('80');
    expect(getState().project.layouts[0]!.colos[0]!.rows[0]!.powerBudgetKw).toBe(80);

    act(() => {
      setSelExternal({ kind: 'tray', ids: ['t1'] });
    });
    const offsetInput = findByLabel(container, 'Offset mm (+ east/south)')!;
    expect(offsetInput.value).toBe('0');
    typeField(offsetInput, '');
    expect(offsetInput.value).toBe('');
    typeField(offsetInput, '-');
    expect(offsetInput.value).toBe('-');
    typeField(offsetInput, '-3');
    typeField(offsetInput, '-30');
    typeField(offsetInput, '-300');
    expect(offsetInput.value).toBe('-300');
    expect(getState().project.layouts[0]!.colos[0]!.trays[0]!.offsetMm).toBe(-300);
  });

  it('defers commits with commitOnBlur until blur, Enter, Ctrl+S, or native change, reverts on Escape/invalid/below-min, and handles max, mixed, and onClear', async () => {
    const commits: number[] = [];

    function Harness() {
      const [val, setVal] = useState(20000);
      return (
        <BatchNumber
          label="Room width mm"
          value={val}
          min={1}
          max={50000}
          commitOnBlur
          onChange={(next) => {
            commits.push(next);
            setVal(next);
          }}
        />
      );
    }

    const view = await render(<Harness />);
    const input = findByLabel(view.container, 'Room width mm', 'input', { exact: true })!;
    expect(input.value).toBe('20000');

    act(() => input.focus());
    setInputValue(input, '');
    setInputValue(input, '2');
    setInputValue(input, '24');
    setInputValue(input, '24000');
    expect(input.value).toBe('24000');
    expect(commits).toEqual([]);

    act(() => {
      input.dispatch('change', { bubbles: true });
      input.blur();
    });
    expect(commits).toEqual([24000]);
    expect(input.value).toBe('24000');

    act(() => input.focus());
    setInputValue(input, '24000');
    act(() => input.blur());
    expect(commits).toEqual([24000]);

    act(() => input.focus());
    setInputValue(input, '26000');
    act(() => {
      input.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(commits).toEqual([24000, 26000]);
    expect(input.value).toBe('26000');
    act(() => input.blur());
    expect(commits).toEqual([24000, 26000]);

    act(() => input.focus());
    setInputValue(input, '2');
    act(() => {
      input.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(input.value).toBe('26000');
    act(() => input.blur());
    expect(commits).toEqual([24000, 26000]);

    act(() => input.focus());
    setInputValue(input, '28000');
    act(() => {
      input.dispatch('keydown', { key: 's', ctrlKey: true, bubbles: true });
    });
    expect(commits).toEqual([24000, 26000, 28000]);
    act(() => input.blur());
    expect(commits).toEqual([24000, 26000, 28000]);

    for (const invalid of ['', '0', '-50', 'abc']) {
      act(() => input.focus());
      setInputValue(input, invalid);
      act(() => input.blur());
      expect(input.value).toBe('28000');
      expect(commits).toEqual([24000, 26000, 28000]);
    }

    act(() => input.focus());
    setInputValue(input, '99999');
    act(() => input.blur());
    expect(commits).toEqual([24000, 26000, 28000, 50000]);
    expect(input.value).toBe('50000');
    view.unmount();

    const onMixedChange = vi.fn();
    const onMixedClear = vi.fn();
    const mixedView = await render(
      <BatchNumber
        label="Width mm"
        value={undefined}
        mixed
        min={1}
        commitOnBlur
        onChange={onMixedChange}
        onClear={onMixedClear}
      />,
    );
    const mixedInput = findByLabel(mixedView.container, 'Width mm', 'input', { exact: true })!;
    expect(mixedInput.placeholder).toBe('mixed');
    act(() => {
      mixedInput.focus();
      mixedInput.blur();
    });
    expect(onMixedChange).not.toHaveBeenCalled();
    expect(onMixedClear).not.toHaveBeenCalled();

    act(() => mixedInput.focus());
    setInputValue(mixedInput, '1');
    setInputValue(mixedInput, '');
    act(() => mixedInput.blur());
    expect(onMixedClear).toHaveBeenCalledTimes(1);

    act(() => mixedInput.focus());
    setInputValue(mixedInput, '1600');
    act(() => mixedInput.blur());
    expect(onMixedChange).toHaveBeenCalledWith(1600);
    mixedView.unmount();

    const onSingleClear = vi.fn();
    const optView = await render(
      <BatchNumber label="Max power kW" value={450} min={0} commitOnBlur onChange={() => {}} onClear={onSingleClear} />,
    );
    const optInput = findByLabel(optView.container, 'Max power kW', 'input', { exact: true })!;
    act(() => optInput.focus());
    setInputValue(optInput, '');
    expect(onSingleClear).not.toHaveBeenCalled();
    act(() => optInput.blur());
    expect(onSingleClear).toHaveBeenCalledTimes(1);
    optView.unmount();
  });
});
