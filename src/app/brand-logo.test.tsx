import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrandLogo } from './brand-logo';
import { APP_BUILD_INFO, formatBuildTooltip } from './build-info';
import { TopBar } from './top-bar';

describe('shell.topbar.brand BrandLogo', () => {
  it('renders role="img", aria-label="DC Lab", theme accent on lab, fixed blue tile, and no DC Lab text node', () => {
    const html = renderToStaticMarkup(<TopBar />);
    const brandMatch = /<div\s+class="brand"([^>]*)>([\s\S]*?)<\/div>\s*<nav\s+class="tabs"/.exec(html);
    expect(brandMatch, 'expected <div class="brand"> immediately before <nav class="tabs">').not.toBeNull();

    const [, brandAttrs, brandInner] = brandMatch!;
    expect(brandAttrs).toContain('role="img"');
    expect(brandAttrs).toContain('aria-label="DC Lab"');

    const textContent = brandInner.replace(/<[^>]+>/g, '').trim();
    expect(textContent).toBe('');
    expect(brandInner).not.toContain('DC Lab');

    const markMatch = /<svg\s+class="brand-mark"([^>]*)>([\s\S]*?)<\/svg>/.exec(brandInner);
    expect(markMatch, 'expected inlined .brand-mark SVG').not.toBeNull();
    expect(markMatch![1]).toContain('height="24"');
    expect(markMatch![2]).toContain('stop-color="#3B82F6"');
    expect(markMatch![2]).toContain('stop-color="#1E40AF"');
    expect([...markMatch![2].matchAll(/<rect\b[^>]*fill="#FFFFFF"/g)]).toHaveLength(3);

    const wordmarkMatch = /<svg\s+class="brand-wordmark"([^>]*)>([\s\S]*?)<\/svg>/.exec(brandInner);
    expect(wordmarkMatch, 'expected inlined .brand-wordmark SVG').not.toBeNull();
    expect(wordmarkMatch![1]).toContain('height="18"');
    const pathFills = [...wordmarkMatch![2].matchAll(/<path\b[^>]*fill="([^"]+)"/g)].map((m) => m[1]);
    expect(pathFills).toHaveLength(5);
    expect(pathFills.slice(0, 2)).toEqual(['currentColor', 'currentColor']);
    for (const fill of pathFills.slice(2)) {
      expect(fill).toMatch(/^var\(--(?:general-)?accent\b/);
    }
  });

  it('styles .brand vertically centered with readable top-bar text color in both dark and light themes', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');
    const brandRule = /(?:^|\n)\.brand\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(brandRule).toContain('align-items: center');
    expect(brandRule).toContain('color: var(--general-text)');
    const lightBrandRule = /:root\[data-theme="light"\]\s+\.brand\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(lightBrandRule).toContain('color: var(--tab-focused-fg)');
  });

  it('shows the injected build version and commit in the BrandLogo tooltip while keeping aria-label="DC Lab"', () => {
    const html = renderToStaticMarkup(<TopBar />);
    const brandMatch = /<div\s+class="brand"([^>]*)>/.exec(html);
    expect(brandMatch, 'expected <div class="brand"> in TopBar markup').not.toBeNull();

    const brandAttrs = brandMatch![1]!;
    expect(brandAttrs).toContain('aria-label="DC Lab"');
    const titleMatch = /\btitle="([^"]+)"/.exec(brandAttrs);
    expect(titleMatch, 'expected title tooltip on BrandLogo').not.toBeNull();
    expect(APP_BUILD_INFO.version.length).toBeGreaterThan(0);
    expect(APP_BUILD_INFO.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(titleMatch![1]).toBe(formatBuildTooltip(APP_BUILD_INFO.version, APP_BUILD_INFO.commit));
    expect(titleMatch![1]).toContain(APP_BUILD_INFO.version);
    expect(titleMatch![1]).toContain(APP_BUILD_INFO.commit);

    const releaseHtml = renderToStaticMarkup(<BrandLogo version="0.1.1" commit="665ee43" />);
    expect(releaseHtml).toContain('aria-label="DC Lab"');
    expect(releaseHtml).toContain('title="DC Lab v0.1.1 · 665ee43"');

    const describedHtml = renderToStaticMarkup(<BrandLogo version="v0.1.0-3-g665ee43" commit="665ee43" />);
    expect(describedHtml).toContain('title="DC Lab v0.1.0-3-g665ee43 · 665ee43"');

    const devHtml = renderToStaticMarkup(<BrandLogo version="dev" commit="" />);
    expect(devHtml).toContain('title="DC Lab dev"');
  });
});
