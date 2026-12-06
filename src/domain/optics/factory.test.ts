import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import {
  connectorMismatch,
  newOptic,
  pigtailFiberMismatch,
  withOpticFormFactor,
  withOpticReach,
  withPackaging,
  withPigtail,
} from './factory';

describe('withOpticFormFactor and connectorMismatch', () => {
  it('normalizes ELSFP laser modules to 0G ELS with no fiber connector and no mismatch', () => {
    const uiElsfp = {
      ...withOpticFormFactor(newOptic('elsfp-ui', 'module'), 'ELSFP'),
      name: 'Acme ELSFP Laser 12W',
      powerW: 12,
    };
    expect(uiElsfp).toMatchObject({
      formFactor: 'ELSFP',
      speedGbps: 0,
      reach: 'ELS',
      fiberConnector: '',
      reachM: 0,
      powerW: 12,
    });
    expect(connectorMismatch(uiElsfp)).toBeUndefined();
  });
});

describe('optic factory and pigtail helpers', () => {
  it('ensures every built-in optic declares packaging and has zero reach, connector, or leg mismatches', () => {
    expect(BUILTIN_CATALOG.optics.every((o) => o.packaging === 'module' || o.packaging === 'pigtail')).toBe(true);
    for (const o of BUILTIN_CATALOG.optics) {
      expect(connectorMismatch(o), `${o.id} (${o.reach} / ${o.fiberConnector})`).toBeUndefined();
      expect(pigtailFiberMismatch(o), o.id).toBeUndefined();
    }
  });

  it('derives matching legs, connector, gender, and SMF/MMF fiber in newOptic, withPackaging, and withOpticReach', () => {
    const created = newOptic('new-pigtail-optic', 'pigtail');
    expect(created).toMatchObject({
      packaging: 'pigtail',
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      pigtail: {
        count: 1,
        connector: 'MPO-16',
        fiberType: 'fiber-sm',
        lengthM: 1,
        gender: 'female',
      },
    });
    expect(connectorMismatch(created)).toBeUndefined();
    expect(pigtailFiberMismatch(created)).toBeUndefined();

    const dr4Plus = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;
    const dr4Pigtail = withPackaging({ ...dr4Plus, id: 'dr4-copy' }, 'pigtail');
    expect(dr4Pigtail.fiberConnector).toBe('2x MPO-12');
    expect(dr4Pigtail.pigtail).toEqual({
      count: 2,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'female',
    });
    expect(connectorMismatch(dr4Pigtail)).toBeUndefined();
    expect(pigtailFiberMismatch(dr4Pigtail)).toBeUndefined();

    const fr4 = BUILTIN_CATALOG.optics.find((o) => o.id === 'qsfpdd-400g-fr4')!;
    const fr4Pigtail = withPackaging({ ...fr4, id: 'fr4-copy' }, 'pigtail');
    expect(fr4Pigtail.fiberConnector).toBe('LC');
    expect(fr4Pigtail.pigtail).toEqual({
      count: 1,
      connector: 'LC',
      fiberType: 'fiber-sm',
      lengthM: 1,
    });
    expect(fr4Pigtail.pigtail?.gender).toBeUndefined();
    expect(connectorMismatch(fr4Pigtail)).toBeUndefined();
    expect(pigtailFiberMismatch(fr4Pigtail)).toBeUndefined();

    const sr8 = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-sr8-ihs') ?? {
      ...newOptic('sr8-mod', 'module'),
      heatSink: 'IHS' as const,
      reach: 'SR8',
      fiberConnector: 'MPO-16',
    };
    const sr8Pigtail = withPackaging({ ...sr8, id: 'sr8-copy' }, 'pigtail');
    expect(sr8Pigtail.fiberConnector).toBe('MPO-16');
    expect(sr8Pigtail.pigtail).toEqual({
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 1,
      gender: 'female',
    });

    const as2xDr4 = withOpticReach({ ...created, pigtail: { ...created.pigtail!, lengthM: 2.5 } }, '2xDR4+');
    expect(as2xDr4.fiberConnector).toBe('2x MPO-12');
    expect(as2xDr4.pigtail).toEqual({
      count: 2,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 2.5,
      gender: 'female',
    });

    const asFr4 = withOpticReach(as2xDr4, 'FR4');
    expect(asFr4.fiberConnector).toBe('LC');
    expect(asFr4.pigtail).toEqual({
      count: 1,
      connector: 'LC',
      fiberType: 'fiber-sm',
      lengthM: 2.5,
    });

    const asSr8 = withOpticReach(asFr4, 'SR8');
    expect(asSr8.fiberConnector).toBe('MPO-16');
    expect(asSr8.pigtail).toEqual({
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 2.5,
      gender: 'female',
    });

    const midType = withOpticReach(asSr8, 'S');
    expect(midType.pigtail).toEqual(asSr8.pigtail);
  });

  it('keeps fiberConnector in sync with pigtail legs and strips pigtail when switched back to module', () => {
    const o = withPigtail(newOptic('x', 'pigtail'), {
      count: 2,
      connector: 'LC',
      fiberType: 'fiber-sm',
      lengthM: 2,
    });
    expect(o.fiberConnector).toBe('2x LC');
    expect(withPackaging(o, 'module').pigtail).toBeUndefined();
  });
});
