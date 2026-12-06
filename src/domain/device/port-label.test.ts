import { describe, expect, it } from 'vitest';
import { portGroup } from '../../test/builders';
import { portLabel } from './port-label';

describe('portLabel', () => {
  it('formats interface form factor, speed, and breakout mode', () => {
    expect(portLabel(portGroup({ formFactor: 'OSFP', speedGbps: 800 }))).toBe('OSFP 800G');
    expect(portLabel(portGroup({ formFactor: 'OSFP', speedGbps: 800 }), '2x400G')).toBe('OSFP 2x400G');
    expect(portLabel(portGroup({ role: 'mgmt', formFactor: 'RJ45', speedGbps: 1 }))).toBe('RJ45 1G');
    expect(portLabel(portGroup({ role: 'outlet', formFactor: 'C13', speedGbps: 0 }))).toBe('C13');
    expect(portLabel(portGroup({ formFactor: 'LC', speedGbps: 0 }))).toBe('LC');
  });
});
