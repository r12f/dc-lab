import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeCableForType } from '../../domain/optics/cable-types';
import { newCable } from '../../domain/optics/factory';
import { CableInspector } from './cable-inspector';

describe('CableInspector', () => {
  it('omits optical fiber summary and per-end power fields on passive copper DAC cables', () => {
    const created = newCable('new-cable');
    const switchedDac = normalizeCableForType({
      ...created,
      type: 'copper-dac',
      ends: {
        a: { ...created.ends.a, connector: 'OSFP' },
        b: { ...created.ends.b, connector: 'OSFP' },
      },
    });

    const html = renderToStaticMarkup(
      <CableInspector cable={switchedDac} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(html).not.toContain('F connected');
    expect(html).not.toContain('Power per end W');
  });
});
