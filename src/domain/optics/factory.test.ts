import { describe, expect, it } from 'vitest';
import { connectorMismatch, newOptic, withOpticFormFactor } from './factory';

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
