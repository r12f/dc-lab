import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { DESIGN_SCHEMA } from '../domain/design/types';
import { ITEM_SCHEMA } from '../domain/items/types';
import { newLayout } from '../domain/layout/factory';
import { TOPOLOGY_SCHEMA } from '../domain/topo/virtual';
import { projectFiles } from '../io/gateway';
import { useAppStore } from '../state/store';
import { project, rackDesign } from '../test/builders';
import { click, renderModule } from '../test/ui';
import { MODULES } from './modules';
import { TopBar } from './top-bar';

const origOpenFile = projectFiles.openFile;

afterEach(() => {
  projectFiles.openFile = origOpenFile;
});

describe('TopBar standalone Open and New actions', () => {
  it('navigates to designer, layout, topo, and vendor item on standalone Open and clears catalog selections on New', async () => {
    const view = await renderModule(<TopBar />, { project: project(), tab: 'devices' });
    const { container, getState } = view;

    const standaloneCases = [
      {
        name: 'design-v1.json',
        json: JSON.stringify({
          ...rackDesign({ id: 'leaf-rack', name: 'Leaf Rack', templateId: BUILTIN_CATALOG.racks[0]!.id }),
          schema: DESIGN_SCHEMA,
        }),
        tab: 'designer' as const,
        sel: 'leaf-rack',
      },
      {
        name: 'design-alias.json',
        json: JSON.stringify({
          ...rackDesign({ id: 'spine-rack', name: 'Spine Rack', templateId: BUILTIN_CATALOG.racks[0]!.id }),
          schema: 'dc-lab/design@1',
        }),
        tab: 'designer' as const,
        sel: 'spine-rack',
      },
      {
        name: 'hall-layout.json',
        json: JSON.stringify(newLayout('hall-1', 'Hall 1')),
        tab: 'layout' as const,
        sel: 'hall-1',
      },
      {
        name: 'fabric-topo.json',
        json: JSON.stringify({
          schema: TOPOLOGY_SCHEMA,
          id: 'pod-topo',
          name: 'Pod Topo',
          source: 'device_set_groups: {}\ntopo: []\n',
        }),
        tab: 'topo' as const,
        sel: 'pod-topo',
      },
      {
        name: 'vendor-item.json',
        json: JSON.stringify({
          schema: ITEM_SCHEMA,
          id: 'acme-sw-item',
          name: 'Acme SKU-1',
          target: 'device',
          itemId: 'test-switch',
          vendor: 'Acme',
          model: 'SKU-1',
          properties: { 'property-1': 'Pod-A' },
        }),
        tab: 'devices' as const,
        sel: 'item:acme-sw-item',
      },
    ];

    for (const c of standaloneCases) {
      projectFiles.openFile = async () => ({
        ref: { name: c.name } as never,
        text: c.json,
      });
      const menu = container.querySelector('.project-menu')!;
      click(menu.querySelector('[aria-label="Open menu"]')!);
      await act(async () => {
        const openItem = menu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
        openItem.click();
      });
      expect(getState().tab).toBe(c.tab);
      expect(getState().selected[c.tab]).toBe(c.sel);
    }

    act(() => {
      getState().select('devices', 'custom-sw');
      getState().select('racks', BUILTIN_CATALOG.racks[0]!.id);
      getState().select('optics', `optic:${BUILTIN_CATALOG.optics[0]!.id}`);
    });
    const newBtn = container
      .querySelector('.project-menu')!
      .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0]!;
    click(newBtn);

    expect(getState().selected.devices).toBeUndefined();
    expect(getState().selected.racks).toBeUndefined();
    expect(getState().selected.optics).toBeUndefined();
  });
});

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
  const navInner = navMatch![1]!;

  const groupRe = /<div\s+role="group"\s+aria-labelledby="([^"]+)"\s+class="([^"]+)">([\s\S]*?)<\/div>/g;
  const groups: ParsedGroup[] = [];
  for (const gm of navInner.matchAll(groupRe)) {
    const [, labelledBy, className, groupInner] = gm;
    const spanMatch = /<span\s+id="([^"]+)"\s+class="tab-level"\s+title="([^"]+)">([^<]+)<\/span>/.exec(groupInner!);
    expect(spanMatch, 'expected <span class="tab-level"> inside role="group"').not.toBeNull();
    const [, levelId, levelTitle, levelBadge] = spanMatch!;

    const buttonRe = /<button\s+type="button"\s+class="([^"]*)"(?:\s+aria-current="([^"]+)")?>([^<]+)<\/button>/g;
    const buttons: ParsedGroup['buttons'] = [];
    for (const bm of groupInner!.matchAll(buttonRe)) {
      const [, btnClass, ariaCurrent, rawLabel] = bm;
      buttons.push({
        label: rawLabel!.replace(/&amp;/g, '&'),
        active: btnClass!.split(/\s+/).includes('active'),
        ...(ariaCurrent ? { ariaCurrent } : {}),
      });
    }

    groups.push({
      className: className!,
      labelledBy: labelledBy!,
      levelId: levelId!,
      levelBadge: levelBadge!,
      levelTitle: levelTitle!.replace(/&amp;/g, '&'),
      buttons,
    });
  }
  return groups;
}

describe('shell.topbar.tabs and file status', () => {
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

  it('keeps .tab-level un-dimmed and lets .project-menu and .file-name shrink at 1280px without overflowing', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');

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
      expect(html).toMatch(
        /class="file-status"[^>]*title="[^"]*untitled-project\.dclab\.json[^"]*unsaved changes[^"]*"/,
      );
    } finally {
      Object.assign(initial, { file: prevFile, project: prevProject });
    }
  });
});
