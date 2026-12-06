import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../../test/builders';
import { layoutPdu } from './pdu-layout';

describe('layoutPdu', () => {
  it('wraps header management ports two per row inside the strip above the outlet banks', () => {
    const pdu = device({
      id: 'pdu-1',
      name: 'Test PDU',
      category: 'pdu',
      ports: [
        portGroup({ id: 'net', label: 'net', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 0, lanes: 1 }),
        portGroup({ id: 'serial', label: 'serial', role: 'console', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
        portGroup({ id: 'sensor', label: 'sensor', role: 'service', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
        portGroup({ id: 'c1', label: 'c1', role: 'outlet', formFactor: 'C13/C19', count: 4, speedGbps: 0, lanes: 1 }),
      ],
    });
    const layout = layoutPdu(pdu);
    expect(layout.headerPorts.map((p) => [p.x, p.y])).toEqual([
      [layout.headerPorts[0]!.x, 66],
      [layout.headerPorts[1]!.x, 66],
      [layout.headerPorts[0]!.x, 100],
      [layout.headerPorts[1]!.x, 100],
    ]);
    expect(layout.headerPorts.every((p) => p.x >= 0 && p.x + p.w <= layout.width)).toBe(true);
    expect(Math.min(...layout.ports.map((p) => p.y))).toBeGreaterThan(
      Math.max(...layout.headerPorts.map((p) => p.y + p.h)),
    );
  });
});
