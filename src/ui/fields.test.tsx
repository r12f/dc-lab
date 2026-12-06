import { act, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { findByLabel, render, setInputValue } from '../test/ui';
import { NumberField } from './fields';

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
});
