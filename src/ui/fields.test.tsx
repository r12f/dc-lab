import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { newSideElement } from '../domain/rack/side-elements';
import { newRack, type RackTemplate } from '../domain/rack/types';
import { RackInspector } from '../features/racks/rack-inspector';
import { library } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { render, setInputValue } from '../test/ui';
import { NumberField } from './fields';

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
