import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { genericVariantId, isGenericVariant, type ItemVariant } from '../../domain/items/types';
import { newPropertyDef } from '../../domain/properties/properties';
import { device, library, project } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { ItemVariantEditor } from './item-variant-editor';
import { useItemVariants, type ItemVariantCommands } from './use-item-variants';

const noopCommands: ItemVariantCommands = {
  add: () => '',
  duplicate: () => '',
  canDuplicate: () => true,
  save: () => {},
  del: () => {},
  canDelete: () => true,
  isReadOnly: () => false,
};

describe('ItemVariantEditor', () => {
  it('hides Power per end W on passive cable vendor Items while showing it on active AEC cable Items', () => {
    const lib = library();
    const base: ItemVariant = {
      id: 'dac-800g-acme',
      name: 'Acme DAC',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'Acme',
      model: 'DAC-800',
      properties: {},
    };
    const passiveSmf: ItemVariant = { ...base, id: 'lc-smf-acme', itemId: 'lc-smf' };
    const activeAec: ItemVariant = { ...base, id: 'aec-800g-acme', itemId: 'aec-800g' };

    const dacHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={base} itemTypeName="800G OSFP DAC" readOnly={false} commands={noopCommands} />,
    );
    const smfHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={passiveSmf} itemTypeName="LC to LC SMF" readOnly={false} commands={noopCommands} />,
    );
    const aecHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={activeAec} itemTypeName="800G OSFP AEC" readOnly={false} commands={noopCommands} />,
    );

    expect(dacHtml).not.toContain('Power per end W');
    expect(smfHtml).not.toContain('Power per end W');
    expect(aecHtml).toContain('Power per end W');
  });

  it('surfaces Max power is below typical power and item-type placeholder when vendor Typical W exceeds Max W', () => {
    const sw = device({ id: 'acme-sw', name: 'Acme Edge Switch', power: { typicalW: 300, maxW: 500 } });
    const lowMaxSku: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900 },
    };
    const validSku: ItemVariant = {
      ...lowMaxSku,
      id: 'acme-sku-300',
      name: 'Acme SKU-300',
      specs: { typicalW: 900, maxW: 1200 },
    };
    const lib = library({ devices: [sw], variants: [lowMaxSku, validSku] });

    const badHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={lowMaxSku} itemTypeName={sw.name} readOnly={false} commands={noopCommands} />,
    );
    expect(badHtml).toContain('Max power is below typical power');
    expect(badHtml).toContain('placeholder="500 (item type)"');

    const goodHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={validSku} itemTypeName={sw.name} readOnly={false} commands={noopCommands} />,
    );
    expect(goodHtml).not.toContain('Max power is below typical power');
  });

  it('locks Vendor, Model, and Overrides on Generic items while keeping custom properties editable and vendor SKUs unlocked', async () => {
    const sw = device({ id: 'new-switch', name: 'Initial Switch Name' });
    const zoneDef = { ...newPropertyDef('property-1', 'Zone', ['device']), showInBom: true };
    const genericSku: ItemVariant = {
      id: genericVariantId(sw.id),
      name: 'Generic Initial Switch Name',
      target: 'device',
      itemId: sw.id,
      vendor: 'Generic',
      model: 'Initial Switch Name',
      properties: { 'property-1': 'Hall-A' },
    };
    const vendorSku: ItemVariant = {
      id: 'new-switch-item',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      specs: { typicalW: 900 },
      properties: { 'property-1': 'Hall-B' },
    };

    expect(isGenericVariant(genericSku)).toBe(true);
    expect(isGenericVariant(vendorSku)).toBe(false);

    const view = await renderModule(
      async () => {
        const { useLibrary } = await import('../../state/use-library');
        function Probe({ variantId }: { variantId: string }) {
          const lib = useLibrary();
          const commands = useItemVariants(lib);
          const v = lib.variants.get(variantId)!;
          return (
            <ItemVariantEditor
              lib={lib}
              variant={v}
              itemTypeName={lib.devices.get(v.itemId)?.name ?? v.itemId}
              readOnly={commands.isReadOnly(v, lib.devices.sourceOf(v.itemId) === 'builtin')}
              commands={commands}
            />
          );
        }
        return (
          <div>
            <div data-probe="generic">
              <Probe variantId={genericSku.id} />
            </div>
            <div data-probe="vendor">
              <Probe variantId={vendorSku.id} />
            </div>
          </div>
        );
      },
      {
        project: project({ devices: [sw], propertyDefs: [zoneDef], variants: [genericSku, vendorSku] }),
      },
    );

    const genericScope = view.container.querySelector('[data-probe="generic"]')!;
    const disabledFieldsets = genericScope.querySelectorAll('fieldset').filter((fs) => fs.disabled);
    expect(disabledFieldsets).toHaveLength(2);
    expect(disabledFieldsets[0]!.textContent).toContain('Vendor');
    expect(disabledFieldsets[0]!.textContent).toContain('Model / Vendor PN');
    expect(disabledFieldsets[1]!.textContent).toContain('Typical W');
    expect(disabledFieldsets[1]!.textContent).toContain('Max W');
    expect(disabledFieldsets[1]!.textContent).toContain('Weight kg');
    expect(genericScope.querySelectorAll('input').some((inp) => inp.value === 'Hall-A' && !inp.disabled)).toBe(true);

    const vendorScope = view.container.querySelector('[data-probe="vendor"]')!;
    expect(vendorScope.querySelectorAll('fieldset').filter((fs) => fs.disabled)).toHaveLength(0);
  });
});
