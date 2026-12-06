import { describe, expect, it } from 'vitest';
import { moduleFits } from './form-factors';

describe('moduleFits', () => {
  it('accepts QSFP28 in QSFP-DD cages while rejecting mismatched form factors', () => {
    expect(moduleFits('QSFP-DD', 'QSFP28')).toBe(true);
    expect(moduleFits('OSFP', 'QSFP-DD')).toBe(false);
    expect(moduleFits('QSFP28', 'QSFP-DD')).toBe(false);
  });
});
