import { describe, expect, it } from 'vitest';

async function loadFs() {
  return (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
    readFile(path: URL, encoding: 'utf8'): Promise<string>;
    stat(path: URL): Promise<{ size: number; isFile(): boolean }>;
  };
}

const REPO_ROOT = new URL('../../', import.meta.url);

describe('brand icons and README image assets', () => {
  it('links favicon.svg, favicon.ico and apple-touch-icon.png in index.html under ./ and ships each file in public/', async () => {
    const fs = await loadFs();
    const html = await fs.readFile(new URL('index.html', REPO_ROOT), 'utf8');

    expect(html).toContain('<title>DC Lab</title>');

    const links = [...html.matchAll(/<link\b([^>]+)>/gi)].map((m) => m[1]!);
    const iconLinks = links.filter((attrs) => /\brel="(?:icon|apple-touch-icon)"/.test(attrs));
    const hrefs = iconLinks.map((attrs) => /\bhref="([^"]+)"/.exec(attrs)?.[1] ?? '');

    expect(hrefs).toContain('./favicon.svg');
    expect(hrefs).toContain('./favicon.ico');
    expect(hrefs).toContain('./apple-touch-icon.png');

    const icoLink = iconLinks.find((attrs) => attrs.includes('href="./favicon.ico"'));
    expect(icoLink).toBeDefined();
    expect(icoLink).toContain('sizes="16x16 32x32 48x48"');

    const svgLink = iconLinks.find((attrs) => attrs.includes('href="./favicon.svg"'));
    expect(svgLink).toBeDefined();
    expect(svgLink).toContain('type="image/svg+xml"');

    for (const href of hrefs) {
      expect(href.startsWith('./'), `expected relative ./ path for GitHub Pages, got ${href}`).toBe(true);
      const rel = href.slice(2);
      const st = await fs.stat(new URL(`public/${rel}`, REPO_ROOT));
      expect(st.isFile() && st.size > 0, `expected non-empty public/${rel}`).toBe(true);
    }

    for (const extra of ['icon-192.png', 'icon-512.png']) {
      const st = await fs.stat(new URL(`public/${extra}`, REPO_ROOT));
      expect(st.isFile() && st.size > 0, `expected non-empty public/${extra}`).toBe(true);
    }
  });

  it('embeds light/dark logo <picture> in README.md and every referenced image path exists on disk', async () => {
    const fs = await loadFs();
    const readme = await fs.readFile(new URL('README.md', REPO_ROOT), 'utf8');

    expect(readme).toContain('<picture>');
    expect(readme).toMatch(/<source[^>]*prefers-color-scheme:\s*dark[^>]*dclab-logo-dark\.svg/);
    expect(readme).toMatch(/<img[^>]*alt="DC Lab"[^>]*dclab-logo-light\.svg/);

    const imagePaths = new Set<string>();
    for (const m of readme.matchAll(/<(?:img|source)\b[^>]*\b(?:src|srcset)="([^"]+)"/gi)) {
      const target = m[1]!.trim().split(/\s+/)[0]!;
      if (!/^https?:\/\//i.test(target)) imagePaths.add(target);
    }
    for (const m of readme.matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)) {
      const target = m[1]!.trim();
      if (!/^https?:\/\//i.test(target)) imagePaths.add(target);
    }

    expect(imagePaths.size).toBeGreaterThanOrEqual(2);
    for (const rel of imagePaths) {
      const st = await fs.stat(new URL(rel, REPO_ROOT));
      expect(st.isFile() && st.size > 0, `expected README image path ${rel} to exist`).toBe(true);
    }
  });
});
