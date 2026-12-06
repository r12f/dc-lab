import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeviceDefinition } from '../../domain/device/types';
import { device, library, rackFrame } from '../../test/builders';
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
