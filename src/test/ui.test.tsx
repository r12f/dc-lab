import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { emptyProject } from '../domain/project/types';
import {
  clickButton,
  findAllByText,
  findButtonByText,
  findByLabel,
  findByText,
  findElements,
  render,
  renderModule,
  selectOptionsOf,
  setCheckbox,
  setInputValue,
  setSelectValue,
  typeText,
} from './ui';

function SampleForm() {
  const [name, setName] = useState('');
  const [mode, setMode] = useState('alpha');
  const [enabled, setEnabled] = useState(false);
  const [clicks, setClicks] = useState(0);

  return (
    <div>
      <label>
        <span className="field-label">Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        <span className="field-label">Mode</span>
        <select aria-label="Mode" value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="alpha">Alpha</option>
          <option value="beta">Beta</option>
        </select>
      </label>
      <label>
        <span className="field-label">Enabled</span>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
      </label>
      <button onClick={() => setClicks((n) => n + 1)}>Increment</button>
      <button disabled>Locked</button>
      <span className="status">{`${name}|${mode}|${enabled}|${clicks}`}</span>
    </div>
  );
}

describe('UI test kit helpers', () => {
  it('renders a component, drives input/select/checkbox/button interactions, and reads select options', async () => {
    const view = await render(<SampleForm />);
    const nameInput = findByLabel(view.container, 'Name', 'input')!;
    const modeSelect = findByLabel(view.container, 'Mode', 'select')!;
    const enabledBox = findByLabel(view.container, 'Enabled', 'input')!;

    expect(selectOptionsOf(modeSelect)).toEqual(['Alpha', 'Beta']);
    expect(selectOptionsOf('<select aria-label="Mode"><option>Alpha</option><option>Beta</option></select>', 'Mode')).toEqual([
      'Alpha',
      'Beta',
    ]);

    typeText(nameInput, 'DC-1');
    setSelectValue(modeSelect, 'beta');
    setCheckbox(enabledBox, true);
    clickButton(view.container, 'Increment');

    expect(view.container.querySelector('.status')?.textContent).toBe('DC-1|beta|true|1');
    expect(findByText(view.container, 'DC-1|beta|true|1', 'span')).toBeDefined();
    expect(findAllByText(view.container, /Increment|Locked/, 'button')).toHaveLength(2);
    expect(findButtonByText(view.container, 'Locked')?.disabled).toBe(true);
    expect(() => clickButton(view.container, 'Locked')).toThrow('Button is disabled');
    expect(() => clickButton(view.container, 'Missing')).toThrow('Missing button "Missing"');

    setInputValue(nameInput, 'DC-2');
    expect(findByText(view.container, 'DC-2|beta|true|1', 'span')).toBeDefined();
  });

  it('mounts with isolated store state via renderModule and restores the store on unmount', async () => {
    const { useAppStore } = await import('../state/store');
    const prevName = useAppStore.getState().project.name;

    function ReadStore() {
      const name = useAppStore((s) => s.project.name);
      const tab = useAppStore((s) => s.tab);
      return <div className="readout">{`${tab}:${name}`}</div>;
    }

    const view = await renderModule(<ReadStore />, {
      project: emptyProject('Scoped Project'),
      tab: 'racks',
      selected: { racks: 'rack-1' },
    });

    expect(view.container.textContent).toBe('racks:Scoped Project');
    expect(view.getState().selected.racks).toBe('rack-1');

    view.unmount();
    expect(useAppStore.getState().project.name).toBe(prevName);
  });

  it('traverses React element trees with findElements', () => {
    const tree = (
      <div>
        <span>One</span>
        <section>
          <button>Go</button>
        </section>
      </div>
    );
    const buttons = findElements(tree, (el) => el.type === 'button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.props.children).toBe('Go');
  });
});

describe('UI test kit React scheduler teardown', () => {
  const useCounter = create<{ count: number; inc(): void; reset(): void }>((set) => ({
    count: 0,
    inc: () => set((s) => ({ count: s.count + 1 })),
    reset: () => set({ count: 0 }),
  }));

  function SubscribedCounter() {
    const count = useCounter((s) => s.count);
    useEffect(() => () => {}, [count]);
    return <span className="count">{count}</span>;
  }

  let runRaceResetInAfterEach = false;

  afterEach(async () => {
    if (!runRaceResetInAfterEach) return;
    runRaceResetInAfterEach = false;
    const scheduleImmediate = (globalThis as unknown as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
    if (scheduleImmediate) {
      await new Promise<void>((resolve) => {
        scheduleImmediate(() => resolve());
        scheduleImmediate(() => {
          const until = performance.now() + 3;
          let now = performance.now();
          while (now < until) {
            now = performance.now();
          }
        });
      });
    }
    useCounter.getState().inc();
  });

  it('drains React scheduler setImmediate callbacks before restoring DOM globals when afterEach updates a mounted store', async () => {
    useCounter.getState().reset();
    runRaceResetInAfterEach = true;
    const view = await render(<SubscribedCounter />);
    expect(view.container.textContent).toBe('0');
  });

  it('keeps DOM globals alive until afterEach drains React scheduler after an explicit synchronous view.unmount()', async () => {
    expect((globalThis as Record<string, unknown>).window).toBeUndefined();
    useCounter.getState().reset();
    const view = await render(<SubscribedCounter />);
    useCounter.getState().inc();
    await Promise.resolve();
    view.unmount();
    expect(view.container.textContent).toBe('');
  });
});
