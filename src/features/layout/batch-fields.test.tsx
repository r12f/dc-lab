import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { newAisle, newFacility, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import type { DcLayout } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { findByLabel, renderModule, setInputValue } from '../../test/ui';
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
});
