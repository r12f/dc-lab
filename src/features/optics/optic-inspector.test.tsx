import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  connectorMismatch,
  newOptic,
  pigtailFiberMismatch,
  withOpticReach,
  withPigtail,
} from '../../domain/optics/factory';
import { OpticInspector } from './optic-inspector';

describe('OpticInspector pigtail validation warnings', () => {
  it('renders connector, leg-count, and fiber-type mismatch warnings', () => {
    const base = { ...newOptic('pt-ihs', 'pigtail'), heatSink: 'IHS' as const };

    const badConn = withPigtail(base, {
      count: 1,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'female',
    });
    expect(connectorMismatch(badConn)).toBe('DR8 uses MPO-16, not MPO-12.');
    expect(
      renderToStaticMarkup(<OpticInspector optic={badConn} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />),
    ).toContain('DR8 uses MPO-16, not MPO-12.');

    const badLegs = withPigtail(withOpticReach(base, '2xDR4+'), {
      count: 1,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'female',
    });
    expect(connectorMismatch(badLegs)).toBe('2xDR4+ uses 2 legs (2x MPO-8/12), not 1 (MPO-12).');
    expect(
      renderToStaticMarkup(<OpticInspector optic={badLegs} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />),
    ).toContain('2xDR4+ uses 2 legs (2x MPO-8/12), not 1 (MPO-12).');

    const sr8BadFiber = withPigtail(withOpticReach(base, 'SR8'), {
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'male',
    });
    expect(pigtailFiberMismatch(sr8BadFiber)).toBe('SR8 uses Multimode (MMF) fiber, not Single-mode (SMF).');
    expect(
      renderToStaticMarkup(
        <OpticInspector optic={sr8BadFiber} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
      ),
    ).toContain('SR8 uses Multimode (MMF) fiber, not Single-mode (SMF).');
  });
});
