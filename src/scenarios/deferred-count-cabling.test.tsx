import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../domain/design/placement';
import { newLayout } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import { newCable } from '../domain/optics/factory';
import { device, portGroup, project, rackDesign, rackFrame } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { clickButton, findByLabel, renderModule, setInputValue } from '../test/ui';
import { DesignerModule } from '../features/designer/designer-module';
import { DevicesModule } from '../features/devices/devices-module';
import { OpticsModule } from '../features/optics/optics-module';
import { RacksModule } from '../features/racks/racks-module';

function typeDigitsAndBlur(input: FakeElement, digits: string, opts: { clearFirst?: boolean } = {}): void {
  act(() => {
    input.focus();
  });
  if (opts.clearFirst) {
    setInputValue(input, '');
  }
  let buf = '';
  for (const ch of digits) {
    buf += ch;
    setInputValue(input, buf);
  }
  act(() => {
    input.blur();
  });
}

describe('structural count fields preserve cabling across intermediate typed digits', () => {
  it('keeps in-rack cables, profile overrides, and PSU power cords when typing a larger port Count or PSU count in Devices', async () => {
    const sw = device({
      id: 'sw-osfp',
      name: '32x800G Switch',
      category: 'switch',
      psus: { count: 2, inlet: 'C14', ratedW: 1200 },
      ports: [
        portGroup({
          id: 'data',
          label: 'OSFP',
          role: 'data',
          formFactor: 'OSFP',
          count: 32,
          speedGbps: 800,
          lanes: 8,
          face: 'front',
          rows: 2,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: {},
          overrides: { 'data/12': { mode: '2x400G' } },
        },
      ],
    });
    const pdu = device({
      id: 'pdu-1',
      name: '1U PDU',
      category: 'pdu',
      ports: [portGroup({ id: 'outlets', label: 'OUTLETS', role: 'outlet', formFactor: 'C13', count: 8 })],
    });
    const frame = rackFrame({ id: 'frame-42', units: 42 });
    const design = rackDesign({
      id: 'rack-a',
      name: 'Rack A',
      abbr: 'RA',
      templateId: frame.id,
      placements: [
        newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p2', sw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('p3', pdu.id, 'PDU1', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-data-6',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'p1', portRef: 'data/6' }],
          to: [{ placementId: 'p2', portRef: 'data/6' }],
        },
        {
          id: 'c-data-12',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'p1', portRef: 'data/12' }],
          to: [{ placementId: 'p2', portRef: 'data/12' }],
        },
        {
          id: 'c-psu-2',
          mediaId: 'power-c13-c14',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'p3', portRef: 'outlets/1' }],
          to: [{ placementId: 'p1', portRef: 'psu/2' }],
        },
      ],
    });

    const view = await renderModule(<DevicesModule />, {
      project: project({ devices: [sw, pdu], racks: [frame], rackDesigns: [design] }),
      tab: 'devices',
      selected: { devices: sw.id },
    });

    const countInput = findByLabel(view.container, 'Count', 'input', { exact: true })!;
    expect(countInput).toBeDefined();
    typeDigitsAndBlur(countInput, '36');

    expect(view.getState().project.devices[0]!.ports[0]!.count).toBe(36);
    expect(view.getState().project.devices[0]!.breakoutProfiles[0]!.overrides['data/12']).toEqual({ mode: '2x400G' });
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual([
      'c-data-6',
      'c-data-12',
      'c-psu-2',
    ]);

    const psuInput = findByLabel(view.container, 'PSUs', 'input', { exact: true })!;
    expect(psuInput).toBeDefined();
    typeDigitsAndBlur(psuInput, '4', { clearFirst: true });

    expect(view.getState().project.devices[0]!.psus?.count).toBe(4);
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual([
      'c-data-6',
      'c-data-12',
      'c-psu-2',
    ]);

    typeDigitsAndBlur(countInput, '8');
    expect(view.getState().project.devices[0]!.ports[0]!.count).toBe(8);
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual(['c-data-6', 'c-psu-2']);
  });

  it('keeps in-rack cables when typing a larger or rejected Repeat count in Rack Designer and prunes only on final shrink', async () => {
    const sw = device({
      id: 'sw-mgmt',
      name: 'Mgmt Switch',
      category: 'switch',
      ports: [portGroup({ id: 'mgmt', label: 'MGMT', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
    });
    const srv = device({
      id: 'srv-rep',
      name: 'Repeatable Server',
      category: 'server',
      repeatable: true,
      ports: [portGroup({ id: 'bmc', label: 'BMC', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 })],
    });
    const frame = rackFrame({ id: 'frame-42', units: 42 });
    const srvPlacement = {
      ...newPlacement('p-srv', srv.id, 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
      repeat: 4,
    };
    const design = rackDesign({
      id: 'rack-b',
      name: 'Rack B',
      abbr: 'RB',
      templateId: frame.id,
      placements: [
        newPlacement('p-sw', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        srvPlacement,
      ],
      cables: [
        {
          id: 'c-srv2',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'p-srv@2', portRef: 'bmc/1' }],
          to: [{ placementId: 'p-sw', portRef: 'mgmt/1' }],
        },
        {
          id: 'c-srv3',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'p-srv@3', portRef: 'bmc/1' }],
          to: [{ placementId: 'p-sw', portRef: 'mgmt/2' }],
        },
      ],
    });

    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [sw, srv], racks: [frame], rackDesigns: [design] }),
      tab: 'designer',
      selected: { designer: design.id },
    });

    const srvLabel = view.container.queryAll((el) => el.tagName === 'text' && el.textContent.includes('SRV1'))[0]!;
    act(() => {
      view.doc.browserPointerClickSequence(srvLabel);
    });
    clickButton(view.container, 'Device');

    const repeatInput = findByLabel(view.container, 'Repeat', 'input')!;
    expect(repeatInput).toBeDefined();
    typeDigitsAndBlur(repeatInput, '12');

    expect(view.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'p-srv')?.repeat).toBe(12);
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual(['c-srv2', 'c-srv3']);

    typeDigitsAndBlur(repeatInput, '99');
    expect(view.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'p-srv')?.repeat).toBe(12);
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual(['c-srv2', 'c-srv3']);

    typeDigitsAndBlur(repeatInput, '2');
    expect(view.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'p-srv')?.repeat).toBe(2);
    expect(view.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual(['c-srv2']);
  });

  it('keeps DC Layout cross-rack cables when raising rack Units and keeps unbound cable ends when raising cable Connectors', async () => {
    const sw = device({
      id: 'sw-xc',
      name: 'Leaf Switch',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'custom-42', name: 'Custom 42RU', units: 42 });
    const cable = {
      ...newCable('custom-breakout'),
      name: 'Custom Breakout',
      type: 'fiber-sm' as const,
      ends: { a: { count: 1, connector: 'MPO-16' }, b: { count: 4, connector: 'LC duplex' } },
    };
    const design = rackDesign({
      id: 'rack-xc',
      name: 'Leaf Rack',
      abbr: 'LF',
      templateId: frame.id,
      placements: [newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
      crossRack: [{ placementId: 'p1', portRef: 'osfp/1' }],
      cables: [
        {
          id: 'c-unbound',
          mediaId: cable.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'p1', portRef: '' }],
          to: [
            { placementId: 'p1', portRef: '' },
            { placementId: 'p1', portRef: '' },
            { placementId: 'p1', portRef: '' },
          ],
        },
      ],
    });
    const rowAdded = addRowAfter(newLayout('dc-1', 'DC 1'));
    const rowId = rowAdded.id!;
    const layout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: design.id, label: 'R1' },
        { id: 'r2', rowId, startTile: 1, designId: design.id, label: 'R2' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aec-800g',
          from: [{ assignmentId: 'r1', placementId: 'p1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2', placementId: 'p1', portRef: 'osfp/1' }],
        },
      ],
    };

    const racksView = await renderModule(<RacksModule />, {
      project: project({ devices: [sw], racks: [frame], cableMedia: [cable], rackDesigns: [design], layouts: [layout] }),
      tab: 'racks',
      selected: { racks: frame.id },
    });

    const unitsInput = findByLabel(racksView.container, 'Units', 'input', { exact: true })!;
    typeDigitsAndBlur(unitsInput, '48');
    expect(racksView.getState().project.racks[0]!.units).toBe(48);
    expect(racksView.getState().project.layouts[0]!.crossCables?.map((c) => c.id)).toEqual(['xc-1']);
    racksView.unmount();

    const opticsView = await renderModule(<OpticsModule />, {
      project: project({ devices: [sw], racks: [frame], cableMedia: [cable], rackDesigns: [design], layouts: [layout] }),
      tab: 'optics',
      selected: { optics: `cable:${cable.id}` },
    });

    const sections = opticsView.container.querySelectorAll('section.section');
    const bEndSection = sections.find((s) => s.querySelector('h3')?.textContent.trim() === 'B end')!;
    const connectorsInput = findByLabel(bEndSection, 'Connectors', 'input', { exact: true })!;
    typeDigitsAndBlur(connectorsInput, '16');

    expect(opticsView.getState().project.cableMedia[0]!.ends.b.count).toBe(16);
    expect(opticsView.getState().project.rackDesigns[0]!.cables[0]!.to).toHaveLength(3);
  });
});
