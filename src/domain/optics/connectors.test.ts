import { describe, expect, it } from 'vitest';
import {
  connectorFamily,
  connectorsMate,
  defaultFibers,
  genderFits,
  genderedConnector,
  isMultiFiber,
} from './connectors';

describe('connectors', () => {
  it('mates compatible MPO, MTP, MMC, duplex fiber, and C13/C19 power connectors', () => {
    expect(connectorsMate('MPO-8', 'MPO-12')).toBe(true);
    expect(connectorsMate('MMC', 'MMC-16')).toBe(true);
    expect(connectorsMate('MPO-16', 'MPO-12')).toBe(false);

    expect(connectorsMate('MTP', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-8', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-12', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-12', 'MPO-8')).toBe(true);
    expect(connectorsMate('MTP-16', 'MPO-16')).toBe(true);
    expect(connectorsMate('MTP-24', 'MPO-24')).toBe(true);
    expect(connectorsMate('MTP-16', 'MPO-12')).toBe(false);
    expect(connectorsMate('LC duplex', 'LC')).toBe(true);
    expect(connectorsMate('MDC', 'MDC')).toBe(true);
    expect(connectorsMate('MDC', 'LC')).toBe(false);

    expect([connectorsMate('C13/C19', 'C14'), connectorsMate('C20', 'C13/C19'), connectorsMate('C13/C19', 'C13')]).toEqual([
      true,
      true,
      false,
    ]);
    expect([connectorsMate('C13', 'C14'), connectorsMate('C19', 'C14')]).toEqual([true, false]);
  });

  it('classifies MTP as multi-fiber MPO family mates and duplex fiber connectors as 2F non-multi-fiber', () => {
    expect(['MTP', 'MTP-8', 'MTP-12', 'MTP-16', 'MTP-24'].map(isMultiFiber)).toEqual([true, true, true, true, true]);
    expect([isMultiFiber('MDC'), isMultiFiber('LC')]).toEqual([false, false]);

    expect(connectorFamily('MTP')).toBe('MPO-12');
    expect(connectorFamily('MTP-8')).toBe('MPO-12');
    expect(connectorFamily('MTP-12')).toBe('MPO-12');
    expect(connectorFamily('MTP-16')).toBe('MPO-16');
    expect(connectorFamily('MTP-24')).toBe('MPO-24');

    expect(defaultFibers('MTP')).toBe(12);
    expect(defaultFibers('MTP-8')).toBe(8);
    expect(defaultFibers('MTP-12')).toBe(12);
    expect(defaultFibers('MTP-16')).toBe(16);
    expect(defaultFibers('MTP-24')).toBe(24);
    expect(defaultFibers('MDC')).toBe(2);
    expect(defaultFibers('LC duplex')).toBe(2);
    expect(defaultFibers('FC')).toBe(2);
    expect(defaultFibers('ST')).toBe(2);
  });

  it('appends M/F gender suffixes only on multi-fiber connectors and ignores gender on duplex connectors', () => {
    expect(genderedConnector('MMC-16', 'female')).toBe('MMC-16F');
    expect(genderedConnector('MMC-16', 'male')).toBe('MMC-16M');
    expect(genderedConnector('MPO-8', 'male')).toBe('MPO-8M');
    expect(genderedConnector('MTP-12', 'female')).toBe('MTP-12F');
    expect(genderedConnector('MTP-16', 'male')).toBe('MTP-16M');
    expect(genderedConnector('LC', 'female')).toBe('LC');
    expect(genderedConnector('MDC', 'female')).toBe('MDC');
    expect(genderedConnector('MPO-12')).toBe('MPO-12');

    expect(genderFits('female', 'male', 'LC')).toBe(true);
    expect(genderFits('female', 'male', 'MDC')).toBe(true);
    expect(genderFits('female', 'male', 'MPO-12')).toBe(false);
    expect(genderFits('female', 'male', 'MTP-12')).toBe(false);
  });
});
