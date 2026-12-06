import { act, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { newSideElement } from '../domain/rack/side-elements';
import { newRack, type RackTemplate } from '../domain/rack/types';
import { RackInspector } from '../features/racks/rack-inspector';
import { library } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { findByLabel, render, setInputValue } from '../test/ui';
import { CommaListField, NumberField, TextField } from './fields';

describe('NumberField keyboard entry', () => {
  it('preserves empty and below-min intermediate keystrokes, clamps on blur, rejects negatives, and supports fractional steps', async () => {
    let rack: RackTemplate = {
      ...newRack('new-rack'),
      widthMm: 600,
      sideElements: [
        {
          ...newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1000, units: 42 }),
          slots: [
            { position: 22, units: 21 },
            { position: 1, units: 21 },
          ],
        },
      ],
    };
    let cableLen = 2;

    const makeElement = () => {
      const lib = library({ racks: [rack] });
      return (
        <div>
          <RackInspector
            lib={lib}
            variants={{
              save: () => {},
              add: () => '',
              duplicate: () => '',
              del: () => {},
              canDelete: () => false,
              isReadOnly: () => false,
            }}
            rack={rack}
            readOnly={false}
            selectedElementId="sidepod-left"
            onChange={(next) => {
              rack = next;
              view.rerender(makeElement());
            }}
            onDuplicate={() => {}}
            onSelectElement={() => {}}
          />
          <NumberField
            label="Length m"
            value={cableLen}
            min={0.5}
            step={0.5}
            onChange={(v) => {
              cableLen = v;
              view.rerender(makeElement());
            }}
          />
        </div>
      );
    };

    const view = await render(makeElement());

    const findInput = (label: string, index = 0): FakeElement => {
      const labels = view.container.queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          el.queryAll((s) => s.className === 'field-label' && s.textContent === label).length > 0,
      );
      return labels[index]!.queryAll((el) => el.tagName === 'INPUT')[0]!;
    };

    const widthInp = findInput('Width mm', 0);
    expect(widthInp.value).toBe('600');
    act(() => widthInp.focus());
    setInputValue(widthInp, '');
    expect(widthInp.value).toBe('');
    expect(rack.widthMm).toBe(600);
    setInputValue(widthInp, '8');
    expect(widthInp.value).toBe('8');
    expect(rack.widthMm).toBe(8);
    setInputValue(widthInp, '80');
    setInputValue(widthInp, '800');
    expect(widthInp.value).toBe('800');
    expect(rack.widthMm).toBe(800);
    act(() => widthInp.blur());
    expect(widthInp.value).toBe('800');

    const sideDepthInp = findInput('Depth mm', 1);
    expect(sideDepthInp.value).toBe('1000');
    act(() => sideDepthInp.focus());
    setInputValue(sideDepthInp, '6');
    expect(sideDepthInp.value).toBe('6');
    expect(rack.sideElements[0]!.depthMm).toBe(1000);
    setInputValue(sideDepthInp, '65');
    expect(sideDepthInp.value).toBe('65');
    expect(rack.sideElements[0]!.depthMm).toBe(65);
    setInputValue(sideDepthInp, '650');
    expect(sideDepthInp.value).toBe('650');
    expect(rack.sideElements[0]!.depthMm).toBe(650);
    act(() => sideDepthInp.blur());

    act(() => sideDepthInp.focus());
    setInputValue(sideDepthInp, '5');
    expect(sideDepthInp.value).toBe('5');
    act(() => sideDepthInp.blur());
    expect(sideDepthInp.value).toBe('10');
    expect(rack.sideElements[0]!.depthMm).toBe(10);

    act(() => widthInp.focus());
    setInputValue(widthInp, '-100');
    expect(widthInp.value).toBe('1');
    expect(rack.widthMm).toBe(1);
    act(() => widthInp.blur());

    const emptyKgInp = findInput('Empty kg', 0);
    act(() => emptyKgInp.focus());
    setInputValue(emptyKgInp, '-200');
    expect(emptyKgInp.value).toBe('0');
    expect(rack.emptyWeightKg).toBe(0);
    act(() => emptyKgInp.blur());

    const lenInp = findInput('Length m', 0);
    act(() => lenInp.focus());
    setInputValue(lenInp, '');
    setInputValue(lenInp, '0');
    expect(lenInp.value).toBe('0');
    setInputValue(lenInp, '0.5');
    expect(lenInp.value).toBe('0.5');
    expect(cableLen).toBe(0.5);
    act(() => lenInp.blur());
  });
});

describe('NumberField commitOnBlur', () => {
  it('holds typed drafts until blur, Enter, Ctrl+S, or native change, and reverts on Escape', async () => {
    const commits: number[] = [];

    function Harness({ min = 0, max }: { min?: number; max?: number }) {
      const [val, setVal] = useState(32);
      return (
        <NumberField
          label="Count"
          value={val}
          min={min}
          max={max}
          commitOnBlur
          onChange={(next) => {
            commits.push(next);
            setVal(next);
          }}
        />
      );
    }

    const view = await render(<Harness />);
    const input = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    expect(input.value).toBe('32');

    act(() => input.focus());
    setInputValue(input, '');
    setInputValue(input, '3');
    setInputValue(input, '36');
    expect(input.value).toBe('36');
    expect(commits).toEqual([]);

    act(() => {
      input.dispatch('change', { bubbles: true });
      input.blur();
    });
    expect(commits).toEqual([36]);
    expect(input.value).toBe('36');

    act(() => input.focus());
    setInputValue(input, '37');
    act(() => {
      input.dispatch('change', { bubbles: true });
    });
    expect(commits).toEqual([36, 37]);
    act(() => input.blur());
    expect(commits).toEqual([36, 37]);

    act(() => input.focus());
    setInputValue(input, '4');
    setInputValue(input, '40');
    expect(commits).toEqual([36, 37]);
    act(() => {
      input.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(commits).toEqual([36, 37, 40]);
    act(() => input.blur());
    expect(commits).toEqual([36, 37, 40]);

    act(() => input.focus());
    setInputValue(input, '2');
    act(() => {
      input.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(input.value).toBe('40');
    act(() => input.blur());
    expect(commits).toEqual([36, 37, 40]);

    act(() => input.focus());
    setInputValue(input, '48');
    expect(commits).toEqual([36, 37, 40]);
    act(() => {
      input.dispatch('keydown', { key: 's', ctrlKey: true, bubbles: true });
    });
    expect(commits).toEqual([36, 37, 40, 48]);
    act(() => input.blur());
    expect(commits).toEqual([36, 37, 40, 48]);

    setInputValue(input, '50');
    act(() => {
      input.dispatch('change', { bubbles: true });
    });
    expect(commits).toEqual([36, 37, 40, 48, 50]);
  });

  it('clamps out-of-range drafts on commit and restores prior value on badInput or empty min > 0', async () => {
    const onChange = vi.fn();

    const view = await render(
      <NumberField label="Repeat" value={4} min={1} max={16} commitOnBlur onChange={onChange} />,
    );
    const input = findByLabel(view.container, 'Repeat', 'input', { exact: true })!;

    act(() => input.focus());
    setInputValue(input, '');
    act(() => input.blur());
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('4');

    act(() => input.focus());
    setInputValue(input, '99');
    act(() => input.blur());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(16);

    onChange.mockClear();
    act(() => input.focus());
    setInputValue(input, '');
    Object.defineProperty(input, 'validity', { value: { badInput: true }, configurable: true });
    act(() => input.blur());
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('4');
  });

  it('reverts below-min drafts without calling onChange and snaps back while focused when a committed value is rejected', async () => {
    const rejected: number[] = [];

    const view = await render(
      <NumberField
        label="Bottom unit"
        value={36}
        min={1}
        commitOnBlur
        onChange={(next) => {
          rejected.push(next);
        }}
      />,
    );
    const input = findByLabel(view.container, 'Bottom unit', 'input', { exact: true })!;

    for (const belowMin of ['0', '-5']) {
      act(() => input.focus());
      setInputValue(input, belowMin);
      act(() => input.blur());
      expect(rejected).toEqual([]);
      expect(input.value).toBe('36');
    }

    act(() => input.focus());
    setInputValue(input, '1');
    setInputValue(input, '13');
    act(() => {
      input.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(rejected).toEqual([13]);
    expect(input.value).toBe('36');

    act(() => {
      input.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(rejected).toEqual([13]);

    setInputValue(input, '35');
    act(() => {
      input.dispatch('change', { bubbles: true });
    });
    expect(rejected).toEqual([13, 35]);
    expect(input.value).toBe('36');
  });
});

describe('TextField and CommaListField commitOnBlur', () => {
  it('holds CommaListField drafts until blur, Enter, or Ctrl+S, reverts on Escape, and skips no-op commits', async () => {
    const commits: string[][] = [];
    const parse = (raw: string) => raw.split(',').map((s) => s.trim()).filter(Boolean);

    function Harness() {
      const [items, setItems] = useState(['2x400G', '4x200G', '8x100G']);
      return (
        <CommaListField
          label="Breakout modes"
          items={items}
          parse={parse}
          commitOnBlur
          onChange={(next) => {
            commits.push(next);
            setItems(next);
          }}
        />
      );
    }

    const view = await render(<Harness />);
    const input = findByLabel(view.container, 'Breakout modes', 'input', { exact: true })!;
    expect(input.value).toBe('2x400G, 4x200G, 8x100G');

    act(() => input.focus());
    setInputValue(input, '2');
    setInputValue(input, '2x400G, 4x200G');
    expect(input.value).toBe('2x400G, 4x200G');
    expect(commits).toEqual([]);

    act(() => input.blur());
    expect(commits).toEqual([['2x400G', '4x200G']]);
    expect(input.value).toBe('2x400G, 4x200G');

    act(() => input.focus());
    setInputValue(input, '2x400G,  4x200G, ');
    act(() => input.blur());
    expect(commits).toEqual([['2x400G', '4x200G']]);
    expect(input.value).toBe('2x400G, 4x200G');

    act(() => input.focus());
    setInputValue(input, '2');
    act(() => {
      input.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(input.value).toBe('2x400G, 4x200G');
    act(() => input.blur());
    expect(commits).toEqual([['2x400G', '4x200G']]);

    act(() => input.focus());
    setInputValue(input, '2x400G');
    act(() => {
      input.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(commits).toEqual([['2x400G', '4x200G'], ['2x400G']]);
    act(() => input.blur());
    expect(commits).toEqual([['2x400G', '4x200G'], ['2x400G']]);

    act(() => input.focus());
    setInputValue(input, '4x200G');
    act(() => {
      input.dispatch('keydown', { key: 's', ctrlKey: true, bubbles: true });
    });
    expect(commits).toEqual([['2x400G', '4x200G'], ['2x400G'], ['4x200G']]);
    act(() => input.blur());
    expect(commits).toEqual([['2x400G', '4x200G'], ['2x400G'], ['4x200G']]);
  });

  it('holds TextField drafts until blur, Enter, or Ctrl+S and reverts on Escape', async () => {
    const commits: string[] = [];

    function Harness() {
      const [val, setVal] = useState('lc-r');
      return (
        <TextField
          label="Other face group id"
          value={val}
          commitOnBlur
          onChange={(next) => {
            commits.push(next);
            setVal(next);
          }}
        />
      );
    }

    const view = await render(<Harness />);
    const input = findByLabel(view.container, 'Other face group id', 'input', { exact: true })!;
    expect(input.value).toBe('lc-r');

    act(() => input.focus());
    setInputValue(input, 'l');
    expect(commits).toEqual([]);
    act(() => {
      input.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(input.value).toBe('lc-r');
    act(() => input.blur());
    expect(commits).toEqual([]);

    act(() => input.focus());
    setInputValue(input, 'lc-rear');
    expect(commits).toEqual([]);
    act(() => input.blur());
    expect(commits).toEqual(['lc-rear']);
    expect(input.value).toBe('lc-rear');
  });
});
