import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FakeElement } from '../test/dom';
import { click, render } from '../test/ui';
import { Sidebar, type SidebarItem } from './sidebar';

const SAMPLE_ITEMS: SidebarItem[] = [
  {
    id: 'optic:osfp-800g-dr8',
    name: '800G OSFP DR8',
    path: ['OSFP', '800G'],
    children: [
      { id: 'item:osfp-800g-dr8-generic', name: 'Generic / OSFP-800G-DR8', path: ['OSFP', '800G'] },
    ],
  },
  {
    id: 'cable:dac-800g',
    name: '800G OSFP DAC',
    path: ['DAC'],
  },
  {
    id: 'cable:cat6a-patch',
    name: 'Cat6A patch',
    path: ['Other', 'RJ45'],
  },
];

interface MountedHarness {
  container: FakeElement;
  setExternalSelectedId(id: string | undefined): void;
  getSelectedId(): string | undefined;
  folderRow(label: string): FakeElement | undefined;
  itemRow(name: string): FakeElement | undefined;
  buttonByAriaLabel(label: string): FakeElement | undefined;
  visibleFolderLabels(): string[];
  openFolderLabels(): string[];
  visibleItemNames(): string[];
  clickEl(el: FakeElement | undefined, description: string): void;
}

async function mountSidebar(opts: {
  items?: SidebarItem[];
  initialSelectedId?: string;
  defaultCollapsed?: boolean;
}): Promise<MountedHarness> {
  let currentSelected: string | undefined = opts.initialSelectedId;
  let externalSelectSetter: ((id: string | undefined) => void) | undefined;

  function Wrapper() {
    const [sel, setSel] = useState<string | undefined>(opts.initialSelectedId);
    currentSelected = sel;
    externalSelectSetter = setSel;
    return (
      <Sidebar
        title="Optics & Cables"
        items={opts.items ?? SAMPLE_ITEMS}
        filterable
        defaultCollapsed={opts.defaultCollapsed ?? true}
        selectedId={sel}
        onSelect={(id) => setSel(id)}
      />
    );
  }

  const { container } = await render(<Wrapper />);

  const folderNameOf = (el: FakeElement): string =>
    el.querySelector('.sidebar-item-name')?.textContent ?? '';

  const folderCaretOf = (el: FakeElement): string =>
    el.querySelector('.caret')?.textContent ?? '';

  return {
    container,
    setExternalSelectedId(id: string | undefined) {
      act(() => {
        externalSelectSetter?.(id);
      });
    },
    getSelectedId: () => currentSelected,
    folderRow(label: string) {
      return container.queryAll((el) => el.classList.contains('tree-folder') && folderNameOf(el) === label)[0];
    },
    itemRow(name: string) {
      return container.queryAll((el) => el.classList.contains('sidebar-item') && folderNameOf(el) === name)[0];
    },
    buttonByAriaLabel(label: string) {
      return container.querySelector(`button[aria-label="${label}"]`) ?? undefined;
    },
    visibleFolderLabels() {
      return container.querySelectorAll('.tree-folder').map(folderNameOf);
    },
    openFolderLabels() {
      return container
        .queryAll((el) => el.classList.contains('tree-folder') && folderCaretOf(el) === '▾')
        .map(folderNameOf);
    },
    visibleItemNames() {
      return container.querySelectorAll('.sidebar-item').map(folderNameOf);
    },
    clickEl(el: FakeElement | undefined, description: string) {
      if (!el) throw new Error(`Missing element to click: ${description}`);
      click(el);
    },
  };
}

describe('Sidebar defaultCollapsed folder state', () => {
  it('keeps manually expanded folders open and highlights item when clicking Cat6A patch under Other -> RJ45', async () => {
    const ui = await mountSidebar({ defaultCollapsed: true });

    expect(ui.openFolderLabels()).toEqual([]);
    expect(ui.visibleFolderLabels()).toEqual(['DAC', 'OSFP', 'Other']);
    expect(ui.itemRow('Cat6A patch')).toBeUndefined();

    ui.clickEl(ui.folderRow('Other'), 'Other folder');
    expect(ui.openFolderLabels()).toEqual(['Other']);
    expect(ui.folderRow('RJ45')).toBeDefined();

    ui.clickEl(ui.folderRow('RJ45'), 'RJ45 folder');
    expect(ui.openFolderLabels()).toEqual(['Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')).toBeDefined();

    ui.clickEl(ui.itemRow('Cat6A patch'), 'Cat6A patch item');
    expect(ui.getSelectedId()).toBe('cable:cat6a-patch');
    expect(ui.openFolderLabels()).toEqual(['Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')?.classList.contains('active')).toBe(true);

    ui.clickEl(ui.folderRow('DAC'), 'DAC folder');
    ui.clickEl(ui.itemRow('800G OSFP DAC'), '800G OSFP DAC item');
    expect(ui.getSelectedId()).toBe('cable:dac-800g');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')).toBeDefined();
    expect(ui.itemRow('800G OSFP DAC')?.classList.contains('active')).toBe(true);
  });

  it('keeps all folders open after Expand all when selecting Cat6A patch', async () => {
    const ui = await mountSidebar({ defaultCollapsed: true });

    ui.clickEl(ui.buttonByAriaLabel('Expand all'), 'Expand all button');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G', 'Other', 'RJ45']);

    ui.clickEl(ui.itemRow('Cat6A patch'), 'Cat6A patch item');
    expect(ui.getSelectedId()).toBe('cable:cat6a-patch');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G', 'Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')?.classList.contains('active')).toBe(true);
  });

  it('closes all folders and item children on Collapse all, and reveals ancestor folders on a subsequent selectedId change', async () => {
    const ui = await mountSidebar({
      defaultCollapsed: true,
      initialSelectedId: 'optic:osfp-800g-dr8',
    });

    expect(ui.openFolderLabels()).toEqual(['OSFP', '800G']);
    const dr8Caret = ui.itemRow('800G OSFP DR8')?.querySelector('.caret') ?? undefined;
    ui.clickEl(dr8Caret, '800G OSFP DR8 caret');
    expect(ui.visibleItemNames()).toContain('Generic / OSFP-800G-DR8');

    ui.clickEl(ui.buttonByAriaLabel('Collapse all'), 'Collapse all button');
    expect(ui.openFolderLabels()).toEqual([]);
    expect(ui.visibleItemNames()).toEqual([]);

    ui.clickEl(ui.folderRow('OSFP'), 'OSFP folder');
    ui.clickEl(ui.folderRow('800G'), '800G folder');
    expect(ui.visibleItemNames()).toEqual(['800G OSFP DR8']);
    ui.clickEl(ui.buttonByAriaLabel('Collapse all'), 'Collapse all button');
    expect(ui.openFolderLabels()).toEqual([]);

    ui.setExternalSelectedId('cable:cat6a-patch');
    expect(ui.openFolderLabels()).toEqual(['Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')?.classList.contains('active')).toBe(true);

    ui.setExternalSelectedId('optic:osfp-800g-dr8');
    expect(ui.openFolderLabels()).toEqual(['OSFP', '800G']);
    expect(ui.itemRow('800G OSFP DR8')?.classList.contains('active')).toBe(true);
  });

  it('preserves default-open behavior and manual toggling when defaultCollapsed is false', async () => {
    const ui = await mountSidebar({ defaultCollapsed: false });

    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G', 'Other', 'RJ45']);

    ui.clickEl(ui.folderRow('Other'), 'Other folder');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G']);
    ui.clickEl(ui.itemRow('800G OSFP DAC'), '800G OSFP DAC item');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G']);

    ui.setExternalSelectedId('cable:cat6a-patch');
    expect(ui.openFolderLabels()).toEqual(['DAC', 'OSFP', '800G', 'Other', 'RJ45']);
    expect(ui.itemRow('Cat6A patch')?.classList.contains('active')).toBe(true);
  });

  it('pins auto-opened ancestor folders open when manually expanding a nested sibling subfolder before selecting another branch', async () => {
    const itemsWithSibling: SidebarItem[] = [
      ...SAMPLE_ITEMS,
      {
        id: 'optic:osfp-400g-dr4',
        name: '400G OSFP DR4',
        path: ['OSFP', '400G'],
      },
    ];
    const ui = await mountSidebar({
      items: itemsWithSibling,
      defaultCollapsed: true,
      initialSelectedId: 'optic:osfp-800g-dr8',
    });

    expect(ui.openFolderLabels()).toEqual(['OSFP', '800G']);

    ui.clickEl(ui.folderRow('400G'), '400G subfolder');
    expect(ui.openFolderLabels()).toEqual(['OSFP', '400G', '800G']);
    expect(ui.itemRow('400G OSFP DR4')).toBeDefined();

    ui.clickEl(ui.folderRow('Other'), 'Other folder');
    ui.clickEl(ui.folderRow('RJ45'), 'RJ45 folder');
    ui.clickEl(ui.itemRow('Cat6A patch'), 'Cat6A patch item');
    expect(ui.getSelectedId()).toBe('cable:cat6a-patch');
    expect(ui.openFolderLabels()).toEqual(['OSFP', '400G', 'Other', 'RJ45']);
    expect(ui.itemRow('400G OSFP DR4')).toBeDefined();
    expect(ui.itemRow('Cat6A patch')?.classList.contains('active')).toBe(true);
  });

  it('renders icon-only Expand all and Collapse all buttons beside the filter input', () => {
    const html = renderToStaticMarkup(
      <Sidebar title="T" filterable items={[{ id: 'a', name: 'A', path: ['F', 'G'] }]} selectedId={undefined} onSelect={() => {}} />,
    );
    const filter = /<div class="sidebar-filter">(.*?)<\/div>/.exec(html)![1]!;
    expect(filter).toContain('aria-label="Expand all"');
    expect(filter).toContain('aria-label="Collapse all"');
    expect(filter.match(/<svg/g)).toHaveLength(2);
  });

  it('keeps sidebar header titles and action buttons single-line without base .btn overriding .btn-icon', async () => {
    const html = renderToStaticMarkup(
      <Sidebar
        title="Optics & Cables"
        items={[]}
        selectedId={undefined}
        onSelect={() => {}}
        onNew={() => {}}
        onDuplicate={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('<h2 title="Optics &amp; Cables">Optics &amp; Cables</h2>');

    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');

    const headRule = /(?:^|\n)\.sidebar-head\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(headRule).toContain('display: flex');
    expect(headRule).toMatch(/gap\s*:\s*[1-9]\d*px/);

    const titleRule = /(?:^|\n)\.sidebar-head\s+h2\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(titleRule).toContain('min-width: 0');
    expect(titleRule).toContain('overflow: hidden');
    expect(titleRule).toContain('text-overflow: ellipsis');
    expect(titleRule).toContain('white-space: nowrap');

    const actionsRule = /(?:^|\n)\.sidebar-head-actions\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(actionsRule).toContain('flex: none');
    expect(actionsRule).toContain('align-items: stretch');

    const actionsBtnRule = /(?:^|\n)\.sidebar-head-actions\s+\.btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(actionsBtnRule).toContain('white-space: nowrap');
    expect(actionsBtnRule).toContain('flex: none');

    const btnIdx = css.search(/(?:^|\n)\.btn\s*\{/);
    const btnIconIdx = css.search(/(?:^|\n)\.btn-icon\s*\{/);
    expect(btnIdx).toBeGreaterThanOrEqual(0);
    expect(btnIconIdx).toBeGreaterThan(btnIdx);
  });
});
