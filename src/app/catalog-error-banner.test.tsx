import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from './app';
import { CatalogErrorBanner } from './catalog-error-banner';

describe('CatalogErrorBanner', () => {
  it('renders nothing when error list is empty and surfaces catalog load errors in App', () => {
    expect(renderToStaticMarkup(<CatalogErrorBanner errors={[]} />)).toBe('');

    const appHtml = renderToStaticMarkup(
      <App
        catalogErrors={[
          { kind: 'optics', file: 'catalog/optics.json', reason: 'HTTP 404 Not Found' },
          { kind: 'cableMedia', file: 'catalog/cables.json', reason: 'Invalid JSON' },
        ]}
      />,
    );
    expect(appHtml).toContain('role="alert"');
    expect(appHtml).toContain('catalog/optics.json');
    expect(appHtml).toContain('404');
    expect(appHtml).toContain('catalog/cables.json');
    expect(appHtml).toContain('Invalid JSON');
  });
});
