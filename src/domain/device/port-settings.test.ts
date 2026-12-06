import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { findProfile } from './breakout';
import { resolvePort } from './port-settings';

describe('resolvePort', () => {
  it('resolves the default mode and matching transceiver fiber connector from a device profile', () => {
    const srv = device({
      id: 'srv-q28',
      category: 'server',
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: { nic: { mode: '1x100G', reach: 'PSM4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [srv] });
    const resolved = resolvePort(lib, srv, 'nic/1', findProfile(srv))!;
    expect([resolved.mode, resolved.optic?.fiberConnector]).toEqual(['1x100G', 'MPO-12']);
  });
});
