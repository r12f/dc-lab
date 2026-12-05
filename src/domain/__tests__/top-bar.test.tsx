import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MODULES, MODULE_GROUPS } from '../../app/modules';
import { TopBar } from '../../app/top-bar';
import { useAppStore } from '../../state/store';

interface ParsedGroup {
  className: string;
  labelledBy: string;
  levelId: string;
  levelBadge: string;
  levelTitle: string;
  buttons: { label: string; active: boolean; ariaCurrent?: string }[];
}

function parseTopBarGroups(html: string): ParsedGroup[] {
  const navMatch = /<nav[^>]*class="tabs"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  expect(navMatch, 'expected <nav class="tabs"> in TopBar markup').not.toBeNull();
  const navInner = navMatch![1];

  const groupRe = /<div\s+role="group"\s+aria-labelledby="([^"]+)"\s+class="([^"]+)">([\s\S]*?)<\/div>/g;
  const groups: ParsedGroup[] = [];
  for (const gm of navInner.matchAll(groupRe)) {
    const [, labelledBy, className, groupInner] = gm;
    const spanMatch = /<span\s+id="([^"]+)"\s+class="tab-level"\s+title="([^"]+)">([^<]+)<\/span>/.exec(groupInner);
    expect(spanMatch, 'expected <span class="tab-level"> inside role="group"').not.toBeNull();
    const [, levelId, levelTitle, levelBadge] = spanMatch!;

    const buttonRe = /<button\s+type="button"\s+class="([^"]*)"(?:\s+aria-current="([^"]+)")?>([^<]+)<\/button>/g;
    const buttons: ParsedGroup['buttons'] = [];
    for (const bm of groupInner.matchAll(buttonRe)) {
      const [, btnClass, ariaCurrent, rawLabel] = bm;
      buttons.push({
        label: rawLabel.replace(/&amp;/g, '&'),
        active: btnClass.split(/\s+/).includes('active'),
        ...(ariaCurrent ? { ariaCurrent } : {}),
      });
    }

    groups.push({
      className,
      labelledBy,
      levelId,
      levelBadge,
      levelTitle: levelTitle.replace(/&amp;/g, '&'),
      buttons,
    });
  }
  return groups;
}

describe('shell.topbar.tabs L10 / L11 / L12 integration-level groups', () => {
  it('declares explicit L10 / L11 / L12 metadata on MODULES and MODULE_GROUPS without parenthetical suffixes', () => {
    expect(MODULES.map((m) => [m.id, m.level, m.label])).toEqual([
      ['devices', 'L10', 'Devices'],
      ['optics', 'L10', 'Optics & Cables'],
      ['racks', 'L11', 'Racks'],
      ['designer', 'L11', 'Rack Designer'],
      ['layout', 'L12', 'DC Layout'],
      ['topo', 'L12', 'Topo Builder'],
    ]);

    for (const m of MODULES) {
      expect(m.label).not.toMatch(/\(L1[012]\)/);
    }

    expect(MODULE_GROUPS.map((g) => ({ level: g.level, ids: g.modules.map((m) => m.id) }))).toEqual([
      { level: 'L10', ids: ['devices', 'optics'] },
      { level: 'L11', ids: ['racks', 'designer'] },
      { level: 'L12', ids: ['layout', 'topo'] },
    ]);
  });

  it('renders semantic role="group" containers with aria-labelledby, tooltips, and accurate active state switching', () => {
    const initial = useAppStore.getInitialState();
    const prevTab = initial.tab;
    try {
      for (const target of MODULES) {
        Object.assign(initial, { tab: target.id });
        const html = renderToStaticMarkup(<TopBar />);

        expect(html).not.toContain('(L10)');
        expect(html).not.toContain('(L11)');
        expect(html).not.toContain('(L12)');

        const groups = parseTopBarGroups(html);
        expect(groups.map((g) => g.levelBadge)).toEqual(['L10', 'L11', 'L12']);
        expect(groups.map((g) => g.buttons.map((b) => b.label))).toEqual([
          ['Devices', 'Optics & Cables'],
          ['Racks', 'Rack Designer'],
          ['DC Layout', 'Topo Builder'],
        ]);

        for (const g of groups) {
          expect(g.labelledBy).toBe(g.levelId);
          expect(g.levelTitle).toContain(g.levelBadge);
          const expectedGroupActive = g.levelBadge === target.level;
          expect(g.className.split(/\s+/).includes('has-active')).toBe(expectedGroupActive);

          for (const b of g.buttons) {
            const isTarget = b.label === target.label;
            expect(b.active).toBe(isTarget);
            expect(b.ariaCurrent).toBe(isTarget ? 'page' : undefined);
          }
        }
      }
    } finally {
      Object.assign(initial, { tab: prevTab });
    }
  });

  it('keeps .tab-level un-dimmed and lets .project-menu / .file-name shrink at 1280px without overflowing', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../../styles/app.css', import.meta.url), 'utf8');

    const tabLevelRule = /\.tab-level\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(tabLevelRule).toContain('color: var(--tab-unfocused-fg)');
    expect(tabLevelRule).not.toMatch(/opacity\s*:\s*0?\.[0-9]+/);

    const activeTabLevelRule = /\.tab-group\.has-active\s+\.tab-level\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(activeTabLevelRule).toContain('color-mix');

    const projectMenuRule = /\.project-menu\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(projectMenuRule).toContain('flex: 0 1 auto');
    expect(projectMenuRule).toContain('min-width: 0');

    const projectMenuBtnRule = /\.project-menu\s+\.btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    const splitBtnRule = /\.split-btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    const projectNameRule = /\.project-name\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(projectMenuBtnRule).toContain('flex: none');
    expect(splitBtnRule).toContain('flex: none');
    expect(projectNameRule).toContain('flex: none');

    const fileNameRule = /\.file-name\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(fileNameRule).toContain('flex: 0 1 auto');
    expect(fileNameRule).toContain('min-width: 48px');
    expect(fileNameRule).toContain('text-overflow: ellipsis');

    const fileDirtyRule = /\.file-dirty\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(fileDirtyRule).toContain('flex: none');
  });

  it('renders the unsaved • indicator outside the truncating .file-name span and reflects dirty state in title', () => {
    const initial = useAppStore.getInitialState();
    const prevFile = initial.file;
    const prevProject = initial.project;
    try {
      const cleanHtml = renderToStaticMarkup(<TopBar />);
      expect(cleanHtml).toContain('<span class="file-name">unsaved</span>');
      expect(cleanHtml).not.toContain('file-dirty');
      expect(cleanHtml).toContain('title="Not saved to a folder yet"');

      Object.assign(initial, {
        file: { name: 'untitled-project.dclab.json' },
        project: { ...prevProject, name: 'Modified Cluster' },
      });
      const html = renderToStaticMarkup(<TopBar />);
      expect(html).toContain('<span class="file-name">untitled-project.dclab.json</span>');
      expect(html).toMatch(/<span class="file-dirty"[^>]*>•<\/span>/);
      expect(html).toMatch(/class="file-status"[^>]*title="[^"]*untitled-project\.dclab\.json[^"]*unsaved changes[^"]*"/);
    } finally {
      Object.assign(initial, { file: prevFile, project: prevProject });
    }
  });
});
