import { describe, expect, it } from 'vitest';

const workflows = import.meta.glob('../../.github/workflows/*.yml', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function workflowByName(filename: string): string {
  const entry = Object.entries(workflows).find(([key]) => key.endsWith(`/${filename}`));
  expect(entry, `missing .github/workflows/${filename}`).toBeDefined();
  return entry![1];
}

describe('GitHub Actions workflows', () => {
  it('defines pull_request, push main, and workflow_dispatch checks with actionlint, lint, typecheck, test, and build', () => {
    const ci = workflowByName('ci.yml');

    expect(ci).toMatch(/\bon:\s*\n\s+pull_request:\s*\n\s+branches:\s*\[main\]/);
    expect(ci).toMatch(/\n\s+push:\s*\n\s+branches:\s*\[main\]/);
    expect(ci).toMatch(/\n\s+workflow_dispatch:/);
    expect(ci).toMatch(/\bpermissions:\s*\n\s+contents:\s*read\b/);
    expect(ci).toMatch(
      /\bconcurrency:\s*\n\s+group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}\s*\n\s+cancel-in-progress:\s*true\b/,
    );
    expect(ci).toContain('runs-on: ubuntu-latest');
    expect(ci).toContain('uses: actions/checkout@v4');
    expect(ci).toContain('uses: actions/setup-node@v4');
    expect(ci).toMatch(/node-version:\s*22/);
    expect(ci).toMatch(/cache:\s*npm/);
    expect(ci).toContain('actionlint');

    const installIdx = ci.indexOf('- run: npm ci');
    const lintIdx = ci.indexOf('- run: npm run lint');
    const typecheckIdx = ci.indexOf('- run: npm run typecheck');
    const testIdx = ci.indexOf('- run: npm test');
    const buildIdx = ci.indexOf('- run: npm run build');
    expect(installIdx).toBeGreaterThan(-1);
    expect(lintIdx).toBeGreaterThan(installIdx);
    expect(typecheckIdx).toBeGreaterThan(lintIdx);
    expect(testIdx).toBeGreaterThan(typecheckIdx);
    expect(buildIdx).toBeGreaterThan(testIdx);
  });

  it('keeps pages.yml deployment trigger intact and fetches full tag history', () => {
    const pages = workflowByName('pages.yml');
    expect(pages).toContain('name: Deploy to GitHub Pages');
    expect(pages).toMatch(/\bon:\s*\n\s+push:\s*\n\s+branches:\s*\[main\]/);
    expect(pages).toContain('fetch-depth: 0');
    expect(pages).toContain('uses: actions/deploy-pages@v4');
  });

  it('defines release.yml with workflow_dispatch inputs, main-only and CI preconditions, version script, zip packaging, and dry-run handling', () => {
    const release = workflowByName('release.yml');

    expect(release).toMatch(/\bon:\s*\n\s+workflow_dispatch:/);
    expect(release).not.toMatch(/\n\s+push:/);
    expect(release).not.toMatch(/\n\s+pull_request:/);
    expect(release).toMatch(
      /\bbump:\s*[\s\S]*?type:\s*choice[\s\S]*?- patch[\s\S]*?- minor[\s\S]*?- major[\s\S]*?default:\s*patch/,
    );
    expect(release).toMatch(/\bdry_run:\s*[\s\S]*?type:\s*boolean[\s\S]*?default:\s*false/);
    expect(release).toContain('refs/heads/main');
    expect(release).toContain('git tag --points-at HEAD --list');
    expect(release).toContain('actions/workflows/ci.yml/runs');
    expect(release).toContain('scripts/release-version.mjs');
    expect(release).toContain('--no-git-tag-version');
    expect(release).toContain('npm ci');
    expect(release).toContain('npm run check');
    expect(release).toContain('npm run build');
    expect(release).toContain('dc-lab-${TAG}.zip');
    expect(release).toContain('cp -R examples');
    expect(release).toContain('releases/generate-notes');
    expect(release).toContain('uses: actions/upload-artifact@v4');
    expect(release).toContain('gh release create');
    expect(release).toContain('--title "DC Lab ${TAG}"');
  });
});
