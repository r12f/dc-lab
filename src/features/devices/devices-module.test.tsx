import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { ItemVariant } from '../../domain/items/types';
import { device, project } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { toItemKey } from '../items/item-key';
import { DevicesModule } from './devices-module';

describe('DevicesModule vendor item spec overrides', () => {
  it('renders overridden power and weight on canvas when a vendor SKU is selected while keeping inherited placeholders at base specs', async () => {
    const sw = device({
      id: 'acme-edge-switch',
      name: 'Acme Edge Switch',
      category: 'switch',
      height: { units: 1 },
      power: { typicalW: 300, maxW: 500 },
      weightKg: 10,
      psus: { count: 2, inlet: 'C14', ratedW: 1000 },
    });
    const deviceSku: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900, maxW: 1200, weightKg: 25 },
    };

    const view = await renderModule(<DevicesModule />, {
      project: project({ devices: [sw], variants: [deviceSku] }),
      tab: 'devices',
      selected: { devices: sw.id },
    });

    expect(view.container.textContent).toContain('Switch · 1RU · 300 W typ / 500 W max · 10 kg · 2x PSU C14');

    act(() => {
      view.getState().select('devices', toItemKey(deviceSku.id));
    });
    expect(view.container.textContent).toContain('Switch · 1RU · 900 W typ / 1.20 kW max · 25 kg · 2x PSU C14');
    expect(view.container.textContent).not.toContain('300 W typ / 500 W max · 10 kg');
    const placeholders = view.container.queryAll((el) => el.tagName === 'INPUT').map((el) => el.getAttribute('placeholder'));
    expect(placeholders).toContain('300 (item type)');
  });
});
