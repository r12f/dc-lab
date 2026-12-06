import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Segmented } from './segmented';

describe('Segmented', () => {
  it('renders one radio per option, checks the selected option, and slides the pill to its index', () => {
    const html = renderToStaticMarkup(
      <Segmented
        value="cabling"
        onChange={() => {}}
        options={[
          { value: 'plan', label: 'Layout' },
          { value: 'cabling', label: 'Cabling' },
          { value: 'tracing', label: 'Tracing' },
        ]}
      />,
    );
    expect(html.match(/role="radio"/g)).toHaveLength(3);
    expect(html).toMatch(/aria-checked="true"[^>]*>Cabling</);
    expect(html).toContain('translateX(100%)');
  });
});
