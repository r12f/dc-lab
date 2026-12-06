import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RackTemplate } from '../../domain/rack/types';
import { rackFrame } from '../../test/builders';
import { click, clickButton, render, setInputValue } from '../../test/ui';
import { SideElementsEditor } from './side-elements-editor';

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

    setInputValue(byAria('Slot 2 bottom RU'), '47');
    setInputValue(byAria('Slot 2 height'), '2');
    expect(latest.sideElements[0]!.slots).toEqual([
      { position: 35, units: 2 },
      { position: 47, units: 2 },
    ]);

    setInputValue(byAria('Slot 2 height'), '3');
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
