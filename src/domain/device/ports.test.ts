import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../test/builders';
import { allPortRefs, cablePortRefs, stackedConnectorRow } from './ports';

describe('stackedConnectorRow', () => {
  it('orders stacked-top-down connectors from top to bottom and stacked from bottom to top', () => {
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked-top-down' }, k, 3))).toEqual([0, 1, 2]);
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked' }, k, 3))).toEqual([2, 1, 0]);
  });
});

describe('cablePortRefs', () => {
  it('appends psu/1..n for cordable PSUs while keeping allPortRefs data-only and omitting busbar PSUs', () => {
    const srv = device({
      id: 'srv-c14',
      category: 'server',
      psus: { count: 2, inlet: 'C14', ratedW: 1200 },
      ports: [
        portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
    });
    const dataOnly = allPortRefs(srv);
    expect(dataOnly).not.toContain('psu/1');
    expect(cablePortRefs(srv)).toEqual([...dataOnly, 'psu/1', 'psu/2']);

    const busbarDev = { ...srv, psus: { count: 1, inlet: 'Busbar 48V', ratedW: 12000 } };
    expect(cablePortRefs(busbarDev)).toEqual(dataOnly);
  });
});
