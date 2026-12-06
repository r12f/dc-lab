import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { App } from '../app/app';
import { newPlacement } from '../domain/design/placement';
import { device, portGroup, project, rackDesign } from '../test/builders';
import { findByLabel, render, renderModule, setInputValue } from '../test/ui';
import { NumberField } from './fields';
import { useDisableNumberInputWheel } from './number-input-wheel';

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function WheelHarness({ onCommit }: { onCommit?: (v: number) => void }) {
  useDisableNumberInputWheel();
  const [count, setCount] = useState(32);
  const [label, setLabel] = useState('OSFP');
  return (
    <div>
      <NumberField
        label="Count"
        value={count}
        min={1}
        commitOnBlur
        onChange={(next) => {
          setCount(next);
          onCommit?.(next);
        }}
      />
      <input aria-label="Text" type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
      <input aria-label="Readonly number" type="number" readOnly value="10" onChange={() => {}} />
    </div>
  );
}

describe('useDisableNumberInputWheel', () => {
  it('blocks wheel-to-step on a focused number input without preventing scroll or blurring, then restores editability', async () => {
    const commits: number[] = [];
    const view = await render(<WheelHarness onCommit={(v) => commits.push(v)} />);
    const input = findByLabel(view.container, 'Count', 'input', { exact: true })!;

    act(() => input.focus());
    setInputValue(input, '3');
    expect(commits).toEqual([]);

    const ev = input.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(view.doc.activeElement).toBe(input);
    expect(input.readOnly).toBe(true);
    expect(commits).toEqual([]);

    const ev2 = input.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(ev2.defaultPrevented).toBe(false);
    expect(input.readOnly).toBe(true);

    await nextMacrotask();
    expect(input.readOnly).toBe(false);
    expect(view.doc.activeElement).toBe(input);
    expect(commits).toEqual([]);
  });

  it('restores readOnly immediately on keydown, beforeinput, pointerdown, and focusout', async () => {
    const view = await render(<WheelHarness />);
    const input = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    act(() => input.focus());

    for (const restoreEvent of ['keydown', 'beforeinput', 'pointerdown', 'focusout'] as const) {
      input.dispatch('wheel', { bubbles: true, cancelable: true });
      expect(input.readOnly).toBe(true);
      input.dispatch(restoreEvent, { bubbles: true, key: '6' });
      expect(input.readOnly).toBe(false);
    }
  });

  it('leaves unfocused number inputs, text inputs, and genuinely readOnly number inputs untouched', async () => {
    const view = await render(<WheelHarness />);
    const numInput = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    const textInput = view.container.querySelector('input[aria-label="Text"]')!;
    const roInput = view.container.querySelector('input[aria-label="Readonly number"]')!;

    numInput.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(numInput.readOnly).toBe(false);

    act(() => textInput.focus());
    textInput.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(textInput.readOnly).toBe(false);

    act(() => roInput.focus());
    expect(roInput.readOnly).toBe(true);
    roInput.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(roInput.readOnly).toBe(true);
    await nextMacrotask();
    expect(roInput.readOnly).toBe(true);
    roInput.dispatch('keydown', { bubbles: true, key: 'ArrowUp' });
    expect(roInput.readOnly).toBe(true);
  });

  it('restores readOnly and detaches listeners on unmount', async () => {
    const view = await render(<WheelHarness />);
    const input = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    act(() => input.focus());
    input.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(input.readOnly).toBe(true);

    view.unmount();
    expect(input.readOnly).toBe(false);

    input.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(input.readOnly).toBe(false);
  });

  it('protects number fields mounted inside App without committing partial drafts or dropping rack cables', async () => {
    const sw = device({
      id: 'sw-1',
      name: 'New switch',
      category: 'switch',
      ports: [portGroup({ id: 'data', label: 'OSFP', role: 'data', formFactor: 'OSFP', count: 32, speedGbps: 800, lanes: 8 })],
    });
    const design = rackDesign({
      id: 'rack-1',
      name: 'New rack design',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p2', sw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          from: [{ placementId: 'p1', portRef: 'data/32' }],
          to: [{ placementId: 'p2', portRef: 'data/32' }],
          route: 'left',
          mediaId: 'dac-800g',
          quantity: 1,
        },
      ],
    });

    const view = await renderModule(<App />, {
      project: project({ devices: [sw], rackDesigns: [design] }),
      tab: 'devices',
      selected: { devices: sw.id },
    });

    const countInput = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    expect(countInput.value).toBe('32');

    act(() => countInput.focus());
    const wheelEv = countInput.dispatch('wheel', { bubbles: true, cancelable: true });
    expect(wheelEv.defaultPrevented).toBe(false);
    expect(countInput.readOnly).toBe(true);
    expect(view.doc.activeElement).toBe(countInput);
    expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(1);

    await nextMacrotask();
    expect(countInput.readOnly).toBe(false);
  });
});
