import { describe, expect, it } from 'vitest';
import { library, rackDesign } from '../../test/builders';
import type { ItemVariant } from '../items/types';
import { cablePowerWPerEnd, opticPowerW } from '../items/variants';
import { bomItem, cableLengthPickKey } from './bom-items';

const itemVariant = (target: ItemVariant['target'], itemId: string, typicalW: number): ItemVariant => ({
  id: `${itemId}-x`,
  name: 'x',
  target,
  itemId,
  vendor: 'Acme',
  model: 'X-1',
  properties: {},
  specs: { typicalW },
});

describe('bomItem and item power overrides', () => {
  it('uses picked item power overrides and falls back to item type power on Generic', () => {
    const lib = library({
      variants: [itemVariant('optic', 'osfp-800g-2xdr4', 15), itemVariant('cable', 'aec-800g', 6)],
    });
    const optic = lib.optics.get('osfp-800g-2xdr4')!;
    const cable = lib.cableMedia.get('aec-800g')!;
    const design = rackDesign({ id: 'd', name: 'D', templateId: 'network-42ru-600' });

    expect([opticPowerW(bomItem(lib, design, optic.id), optic), cablePowerWPerEnd(bomItem(lib, design, cable.id), cable)]).toEqual([
      optic.powerW,
      cable.powerWPerEnd ?? 0,
    ]);

    const picked = { ...design, bomItems: { [optic.id]: `${optic.id}-x`, [cable.id]: `${cable.id}-x` } };
    expect([opticPowerW(bomItem(lib, picked, optic.id), optic), cablePowerWPerEnd(bomItem(lib, picked, cable.id), cable)]).toEqual([
      15,
      6,
    ]);
  });

  it('prefers a cable length pick over the cable type pick and ignores picks of another item type', () => {
    const lib = library({
      variants: [
        itemVariant('cable', 'aec-800g', 6),
        { ...itemVariant('cable', 'aec-800g', 7), id: 'len3' },
      ],
    });
    const design = rackDesign({
      id: 'd',
      name: 'D',
      templateId: 'network-42ru-600',
      bomItems: {
        'aec-800g': 'aec-800g-x',
        [cableLengthPickKey('aec-800g', 3)]: 'len3',
        'mpo8-smf': 'aec-800g-x',
      },
    });

    expect(bomItem(lib, design, 'aec-800g', cableLengthPickKey('aec-800g', 3))?.id).toBe('len3');
    expect(bomItem(lib, design, 'aec-800g', cableLengthPickKey('aec-800g', 2))?.id).toBe('aec-800g-x');
    expect(bomItem(lib, design, 'mpo8-smf')?.id).toBe('mpo8-smf--generic');
  });
});
