import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { newLayout } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
import type { CrossRackCable, DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { click, render } from '../../test/ui';
import { CrossCablingPanel, type CrossSides } from './cross-cabling-panel';

describe('CrossCablingPanel interactive sweep and port warnings', () => {
  it('keeps compatible cables selectable and reports mismatch and occupied-port warnings during interactive sweeps', async () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const qsfp28Switch = device({
      id: 'sw-q28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [qsfp28Switch], racks: [frame] });

    const design = rackDesign({
      id: 'd-repro',
      templateId: frame.id,
      placements: [newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' })],
      crossRack: [5, 6, 7, 8].map((i) => ({ placementId: 'sw2', portRef: `qsfp28/${i}` })),
    });
    const designs = (id: string) => (id === design.id ? design : undefined);
    const rowAdded = addRowAfter(newLayout('dc-repro', 'New layout'));
    let liveLayout: DcLayout = assignTiles(
      lib,
      designs,
      rowAdded.layout,
      [
        { rowId: rowAdded.id!, tile: 0 },
        { rowId: rowAdded.id!, tile: 3 },
      ],
      design.id,
    ).layout;
    let sides: CrossSides = {
      a: liveLayout.assignments[0]!.id,
      b: liveLayout.assignments[1]!.id,
    };

    const makePanel = () => (
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={liveLayout}
        sides={sides}
        onSides={(next) => {
          sides = next;
          view.rerender(makePanel());
        }}
        onChange={(crossCables: CrossRackCable[]) => {
          liveLayout = { ...liveLayout, crossCables };
          view.rerender(makePanel());
        }}
      />
    );

    const view = await render(makePanel());
    const { doc, container } = view;

    const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
    const findCrossPort = (sideIdx: 0 | 1, labelText: string) => {
      const btn = sideCols()[sideIdx]!.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent === labelText,
      )[0];
      expect(btn, `missing cross-port button ${labelText} on side ${sideIdx}`).toBeDefined();
      return btn!;
    };
    const clickCrossPort = (sideIdx: 0 | 1, labelText: string) => {
      const btn = findCrossPort(sideIdx, labelText);
      const neighbour = findCrossPort(sideIdx, labelText === '5' ? '6' : '5');
      act(() => {
        btn.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 200 });
        neighbour.dispatch('pointerover', { pointerId: 1, clientX: 100, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { pointerId: 1, clientX: 100, clientY: 200 });
      });
    };

    clickCrossPort(0, '5');
    clickCrossPort(0, '6');
    clickCrossPort(1, '5');

    const crossSelect = () => container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const crossLabels = () => container.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
    const crossWarns = () =>
      container.queryAll((el) => el.classList.contains('warn')).map((el) => el.textContent);
    const crossButtons = () => container.queryAll((el) => el.tagName === 'BUTTON');

    expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
    expect(crossSelect().disabled).toBe(false);
    expect(crossSelect().options.map((o) => o.textContent)).toEqual([
      '100G QSFP28 AOC',
      '100G QSFP28 DAC (max 3 m < 6.5 m)',
    ]);
    expect(crossWarns()).toEqual(['2 cable(s) on A but 1 on B']);
    expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

    clickCrossPort(1, '6');
    expect(crossWarns()).toEqual([]);
    const assign2Btn = crossButtons().find((b) => b.textContent === 'Assign 2 cables')!;
    expect(assign2Btn.disabled).toBe(false);
    click(assign2Btn);
    expect(liveLayout.crossCables).toHaveLength(2);

    clickCrossPort(0, '5');
    clickCrossPort(1, '7');
    expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
    expect(crossWarns()).toEqual(['qsfp28/5 already has a cable']);
    expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);
  });
});
