import { describe, expect, it } from 'vitest';
import { stackedConnectorRow } from './ports';

describe('stackedConnectorRow', () => {
  it('orders stacked-top-down connectors from top to bottom and stacked from bottom to top', () => {
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked-top-down' }, k, 3))).toEqual([0, 1, 2]);
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked' }, k, 3))).toEqual([2, 1, 0]);
  });
});
