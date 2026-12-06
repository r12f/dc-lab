import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { resolvePort } from '../device/port-settings';
import { cableConnector, compatibleCables } from './optic-match';

describe('optic-match cable connectors and compatibility', () => {
  const sw = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const lib = library({ devices: [sw] });
  const resolveWithReach = (reach: string) =>
    resolvePort(lib, sw, 'osfp/1', { id: 'p', name: 'P', groupDefaults: { osfp: { reach } }, overrides: {} })!;

  it('uses the cage form factor and matches only DAC, AEC, or AOC when no optic is installed', () => {
    const resolved = resolveWithReach('');
    expect(resolved.optic).toBeUndefined();
    expect(cableConnector(resolved.group, resolved.optic, resolved.reach)).toBe('OSFP');
    const cables = compatibleCables(lib, resolved.group, resolved.optic, resolved.reach, resolved.mode);
    expect(cables.length).toBeGreaterThan(0);
    expect(cables.every((c) => ['copper-dac', 'aec', 'aoc'].includes(c.type) && c.speedGbps === 800)).toBe(true);
  });

  it('uses the transceiver fiber connector when an optic module is installed', () => {
    const resolved = resolveWithReach('2xDR4');
    expect(cableConnector(resolved.group, resolved.optic, resolved.reach)).toBe('MPO-12');
  });
});
