import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ItemVariant } from '../../domain/items/types';
import { device, library } from '../../test/builders';
import { ItemsSection } from './items-section';
import type { ItemVariantCommands } from './use-item-variants';

const noopCommands: ItemVariantCommands = {
  add: () => '',
  duplicate: () => '',
  canDuplicate: () => true,
  save: () => {},
  del: () => {},
  canDelete: () => true,
  isReadOnly: () => false,
};

describe('ItemsSection', () => {
  it('lists validation warnings for vendor SKUs whose Typical W exceeds Max W', () => {
    const sw = device({ id: 'acme-sw', name: 'Acme Edge Switch', power: { typicalW: 300, maxW: 500 } });
    const skuInherited: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900 },
    };
    const skuExplicit: ItemVariant = {
      ...skuInherited,
      id: 'acme-sku-200',
      name: 'Acme SKU-200',
      model: 'SKU-200',
      specs: { typicalW: 900, maxW: 600 },
    };
    const lib = library({ devices: [sw], variants: [skuInherited, skuExplicit] });

    const html = renderToStaticMarkup(
      <ItemsSection lib={lib} target="device" itemId={sw.id} commands={noopCommands} onSelect={() => {}} />,
    );
    expect(html).toContain('Acme SKU-100: Max power is below typical power');
    expect(html).toContain('Acme SKU-200: Max power is below typical power');
  });
});
