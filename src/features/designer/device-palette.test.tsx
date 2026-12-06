import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeviceDefinition } from '../../domain/device/types';
import { device, library, rackFrame } from '../../test/builders';
import { render, setInputValue } from '../../test/ui';
import { DevicePalette } from './device-palette';

describe('DevicePalette repeatability badges', () => {
  it('omits repeat badges for side-only and 0U devices even when raw definitions set repeatable', () => {
    const rack = rackFrame({ id: 'rack-48', units: 48 });
    const rawSidepod: DeviceDefinition = {
      ...device({ id: 'raw-spp', name: 'Raw Sidepod Panel', category: 'sidepod-patch-panel', height: { units: 2 } }),
      repeatable: true,
    };
    const rawZeroU: DeviceDefinition = {
      ...device({ id: 'raw-0u', name: 'Raw 0U Panel', category: 'patch-panel', height: { units: 0 } }),
      repeatable: true,
    };
    const lib = library({ devices: [rawSidepod, rawZeroU], racks: [rack] });

    const paletteHtml = renderToStaticMarkup(<DevicePalette lib={lib} rack={rack} onAdd={() => {}} />);
    expect(paletteHtml).not.toContain('Raw Sidepod Panel</span><span class="badge">2RU ×n');
    expect(paletteHtml).not.toContain('0U ×n');
  });
});

describe('DevicePalette empty states and filtering', () => {
  const ruRack = rackFrame({ id: 'rk-ru', units: 42, unitSystem: 'RU' });
  const ouRack = rackFrame({ id: 'rk-ou', units: 44, unitSystem: 'OU' });
  const swRu = device({ id: 'sw-ru', name: '64x800G OSFP Switch', category: 'switch', height: { units: 2, system: 'RU' } });
  const floorPdu = device({ id: 'dc-pdu', name: 'Floor PDU', category: 'dc-pdu', height: { units: 0 } });

  it('points the user to Devices when a project has no rack-mountable devices', () => {
    const emptyLib = library({ racks: [ruRack] });
    const emptyHtml = renderToStaticMarkup(<DevicePalette lib={emptyLib} rack={ruRack} onAdd={() => {}} />);
    expect(emptyHtml).toContain('Create a device in Devices first.');
    expect(emptyHtml).not.toContain('No matches.');
    expect(emptyHtml).not.toContain('for other unit systems hidden');

    const facilityOnlyLib = library({ racks: [ruRack], devices: [floorPdu] });
    const facilityHtml = renderToStaticMarkup(<DevicePalette lib={facilityOnlyLib} rack={ruRack} onAdd={() => {}} />);
    expect(facilityHtml).toContain('Create a device in Devices first.');
    expect(facilityHtml).not.toContain('No matches.');
    expect(facilityHtml).not.toContain('for other unit systems hidden');
  });

  it('explains unit-system hiding when all rack devices use another unit system', () => {
    const lib = library({ racks: [ouRack], devices: [swRu] });
    const html = renderToStaticMarkup(<DevicePalette lib={lib} rack={ouRack} onAdd={() => {}} />);
    expect(html).toContain('1 device(s) for other unit systems hidden (OU rack).');
    expect(html).not.toContain('Create a device in Devices first.');
    expect(html).not.toContain('No matches.');
  });

  it('shows No matches. when filtering hides every compatible device and restores items when cleared', async () => {
    const lib = library({ racks: [ruRack], devices: [swRu] });
    const view = await render(<DevicePalette lib={lib} rack={ruRack} onAdd={() => {}} />);
    const list = view.container.querySelector('.palette-list')!;
    const input = view.container.querySelector('input')!;

    expect(list.textContent).toContain('64x800G OSFP Switch');
    expect(list.textContent).not.toContain('No matches.');

    setInputValue(input, 'nonexistent-filter-query');
    expect(list.textContent).toContain('No matches.');
    expect(list.textContent).not.toContain('Create a device in Devices first.');

    setInputValue(input, '');
    expect(list.textContent).toContain('64x800G OSFP Switch');
    expect(list.textContent).not.toContain('No matches.');
  });
});
