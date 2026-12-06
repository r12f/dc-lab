import { describe, expect, it } from 'vitest';
import { formFactorSpec, heatSinkOf, moduleFits } from './form-factors';

describe('formFactorSpec and heatSinkOf', () => {
  it('classifies C13/C19 as power and MTP / MDC as fiber', () => {
    expect(formFactorSpec('C13/C19').kind).toBe('power');
    expect(formFactorSpec('MTP-12').kind).toBe('fiber');
    expect(formFactorSpec('MTP-16').kind).toBe('fiber');
    expect(formFactorSpec('MDC').kind).toBe('fiber');
  });

  it('defaults unspecified heatSink to RHS and preserves explicit IHS', () => {
    expect(heatSinkOf({})).toBe('RHS');
    expect(heatSinkOf({ heatSink: 'IHS' })).toBe('IHS');
    expect(heatSinkOf({ heatSink: 'RHS' })).toBe('RHS');
  });
});

describe('moduleFits', () => {
  it('accepts QSFP28 in QSFP-DD cages while rejecting mismatched form factors', () => {
    expect(moduleFits('QSFP-DD', 'QSFP28')).toBe(true);
    expect(moduleFits('OSFP', 'QSFP-DD')).toBe(false);
    expect(moduleFits('QSFP28', 'QSFP-DD')).toBe(false);
  });
});
