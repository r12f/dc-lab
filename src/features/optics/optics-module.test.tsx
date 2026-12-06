import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { genericVariantId, type ItemVariant } from '../../domain/items/types';
import { CABLE_SCHEMA, OPTIC_SCHEMA, type CableMedia, type OpticDefinition } from '../../domain/optics/types';
import { project } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { toItemKey } from '../items/item-key';
import { toKey as toOpticCatalogKey } from './catalog-ref';
import { OpticsModule } from './optics-module';

describe('OpticsModule sidebar direct-attach cable grouping', () => {
  it('renders DAC › OSFP speeds high to low (1.6T above 800G) and connector-family breakout folders', async () => {
    const view = await renderModule(<OpticsModule />, {
      project: project(),
      tab: 'optics',
      selected: { optics: toOpticCatalogKey({ catalog: 'cable', id: 'dac-1600g' }) },
    });

    const labels = view.container
      .querySelectorAll('.tree-folder .sidebar-item-name')
      .map((el) => el.textContent);

    const dacIdx = labels.indexOf('DAC');
    const aecIdx = labels.indexOf('AEC');
    expect(dacIdx).toBeGreaterThanOrEqual(0);
    expect(aecIdx).toBeGreaterThan(dacIdx);

    const dacSubtree = labels.slice(dacIdx + 1, aecIdx);
    expect(dacSubtree).toEqual([
      'OSFP',
      '1.6T',
      '800G',
      'QSFP-DD',
      'QSFP-DD<->2xQSFP',
      'QSFP',
      'SFP',
    ]);
    expect(dacSubtree.indexOf('1.6T')).toBeLessThan(dacSubtree.indexOf('800G'));
    expect(dacSubtree).not.toContain('QSFP-DD<->QSFP56');
    expect(dacSubtree).not.toContain('QSFP28');
    expect(dacSubtree).not.toContain('SFP28');
  });

  it('disables Sidebar Duplicate when a Generic optic item is selected', async () => {
    const customOptic = { ...structuredClone(BUILTIN_CATALOG.optics[0]!), id: 'new-optic', name: 'Acme 800G Optic' };
    const view = await renderModule(<OpticsModule />, {
      project: project({ optics: [customOptic] }),
      tab: 'optics',
      selected: { optics: toItemKey(genericVariantId(customOptic.id)) },
    });

    expect(view.container.querySelector('button[aria-label="Duplicate"]')!.disabled).toBe(true);
  });

  it('renders overridden power on optic and active cable canvas drawings while keeping inherited placeholders at base specs', async () => {
    const optic: OpticDefinition = {
      schema: OPTIC_SCHEMA,
      id: 'acme-800g-dr8',
      name: 'Acme 800G OSFP DR8',
      formFactor: 'OSFP',
      reach: 'DR8',
      reachM: 500,
      speedGbps: 800,
      packaging: 'module',
      fiberConnector: 'MPO-12',
      powerW: 14,
    };
    const cable: CableMedia = {
      schema: CABLE_SCHEMA,
      id: 'acme-aec-800g',
      name: 'Acme 800G OSFP AEC',
      type: 'aec',
      speedGbps: 800,
      powerWPerEnd: 3.5,
      maxLengthM: 5,
      color: '#0ea5e9',
      mapping: 'straight',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    };
    const opticSku: ItemVariant = {
      id: 'acme-opt-100',
      name: 'Acme OPT-100',
      target: 'optic',
      itemId: optic.id,
      vendor: 'Acme',
      model: 'OPT-100',
      properties: {},
      specs: { typicalW: 20 },
    };
    const cableSku: ItemVariant = {
      id: 'acme-aec-100',
      name: 'Acme AEC-100',
      target: 'cable',
      itemId: cable.id,
      vendor: 'Acme',
      model: 'AEC-100',
      properties: {},
      specs: { typicalW: 5 },
    };

    const view = await renderModule(<OpticsModule />, {
      project: project({ optics: [optic], cableMedia: [cable], variants: [opticSku, cableSku] }),
      tab: 'optics',
      selected: { optics: toOpticCatalogKey({ catalog: 'optic', id: optic.id }) },
    });

    expect(view.container.textContent).toContain('Pluggable module · 14 W · 500 m');

    act(() => {
      view.getState().select('optics', toItemKey(opticSku.id));
    });
    expect(view.container.textContent).toContain('Pluggable module · 20 W · 500 m');
    expect(view.container.textContent).not.toContain('Pluggable module · 14 W · 500 m');
    expect(view.container.queryAll((el) => el.tagName === 'INPUT').map((el) => el.getAttribute('placeholder'))).toContain(
      '14 (item type)',
    );

    act(() => {
      view.getState().select('optics', toItemKey(cableSku.id));
    });
    expect(view.container.textContent).toContain('5 W per end');
    expect(view.container.textContent).not.toContain('3.5 W per end');
    expect(view.container.queryAll((el) => el.tagName === 'INPUT').map((el) => el.getAttribute('placeholder'))).toContain(
      '3.5 (item type)',
    );
  });
});
