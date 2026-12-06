import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeCableForType } from '../../domain/optics/cable-types';
import type { CableMedia } from '../../domain/optics/types';
import { CableInspector } from './cable-inspector';

describe('CableInspector', () => {
  it('shows Fiber mapping and Polarity on fiber cables and hides them on non-fiber DAC cables', () => {
    const fiberShuffle: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mpo8-4x4-copy',
      name: '4x MPO-8F to 4x MPO-8F shuffle copy',
      type: 'fiber-sm',
      fiberCount: 32,
      mapping: 'shuffle',
      polarity: 'B',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'MPO-8', fibers: 8, gender: 'female' },
        b: { count: 4, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const fiberHtml = renderToStaticMarkup(
      <CableInspector cable={fiberShuffle} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(fiberHtml).toContain('Fiber mapping');
    expect(fiberHtml).toContain('Polarity');

    const normalizedDac = normalizeCableForType({
      ...fiberShuffle,
      type: 'copper-dac',
      speedGbps: 800,
      ends: { a: { count: 4, connector: 'OSFP' }, b: { count: 4, connector: 'OSFP' } },
    });
    const dacHtml = renderToStaticMarkup(
      <CableInspector cable={normalizedDac} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(dacHtml).toContain('Mapping');
    expect(dacHtml).not.toContain('Fiber mapping');
    expect(dacHtml).not.toContain('Polarity');
  });

  it('renders Gender, Polarity, and 12F for MTP-12 cables and omits Gender with 2F for duplex MDC cables', () => {
    const mtpCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mtp12-smf',
      name: 'MTP-12F SMF patch',
      type: 'fiber-sm',
      fiberCount: 12,
      mapping: 'straight',
      polarity: 'B',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MTP-12', gender: 'female' },
        b: { count: 1, connector: 'MTP-12', gender: 'female' },
      },
    };
    const mtpHtml = renderToStaticMarkup(
      <CableInspector cable={mtpCable} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(mtpHtml).toContain('Gender');
    expect(mtpHtml).toContain('Polarity');
    expect(mtpHtml).toContain('12F connected');

    const mdcCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mdc-smf',
      name: 'MDC duplex SMF patch',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: { a: { count: 1, connector: 'MDC' }, b: { count: 1, connector: 'MDC' } },
    };
    const mdcHtml = renderToStaticMarkup(
      <CableInspector cable={mdcCable} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(mdcHtml).toContain('2F connected');
    expect(mdcHtml).not.toContain('Gender');
  });
});
