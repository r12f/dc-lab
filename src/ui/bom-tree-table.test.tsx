import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BomNode } from '../domain/bom/rack-bom-tree';
import { renderModule } from '../test/ui';
import { BomTreeTable } from './bom-tree-table';

const longSwitchName = '48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)';

const sampleTree: BomNode = {
  key: 'rack:gpu',
  label: 'GPU Compute Rack',
  children: [
    {
      key: 'rack:frame',
      label: 'GPU Rack 48RU',
      line: {
        key: 'rack:frame',
        kind: 'rack',
        item: 'GPU Rack 48RU',
        category: 'Rack frame',
        vendorModel: 'Generic GPU Rack 48RU',
        qty: 1,
        unitW: 0,
        notes: [],
      },
      children: [
        {
          key: 'dev:mgmt-sw',
          label: longSwitchName,
          line: {
            key: 'dev:mgmt-sw',
            kind: 'device',
            item: longSwitchName,
            category: 'Switch',
            vendorModel: `Generic ${longSwitchName}`,
            qty: 1,
            unitW: 130,
            siKey: 'mgmt-sw',
            siAdjustable: false,
            notes: ['MGMT1'],
          },
          children: [],
        },
      ],
    },
    {
      key: 'group:empty',
      label: 'Side bay',
      children: [],
    },
  ],
};

describe('BomTreeTable wrapping and column layout', () => {
  it('wraps tree item labels in a hanging-indent container and keeps collapse toggles working', async () => {
    const html = renderToStaticMarkup(
      <BomTreeTable root={sampleTree} filename="gpu-rack" onSiAdjustable={() => {}} />,
    );
    expect(html).toContain('class="bom-item"');
    expect(html).toContain(`class="bom-item-label">${longSwitchName}</span>`);
    expect(html).toContain('class="bom-item-label">Side bay<span class="muted"> — empty</span></span>');
    expect(html).toContain('<th class="num">Qty</th>');
    expect(html).toContain('<th class="num">Total W</th>');
    expect(html).toContain('<td class="num">130 W</td>');

    const { container } = await renderModule(
      <BomTreeTable root={sampleTree} filename="gpu-rack" onSiAdjustable={() => {}} />,
    );
    const carets = container.queryAll((el) => el.classList.contains('bom-caret'));
    expect(container.textContent).toContain(longSwitchName);

    act(() => {
      carets[1]!.click();
    });
    expect(container.textContent).not.toContain(longSwitchName);

    act(() => {
      container.queryAll((el) => el.classList.contains('bom-caret'))[1]!.click();
    });
    expect(container.textContent).toContain(longSwitchName);
  });

  it('allows long BOM item names to wrap with hanging indent while keeping numeric columns single-line', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');

    const firstChildRules = [...css.matchAll(/(?:^|\n)\.bom-tree\s+td:first-child\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
    expect(firstChildRules.length).toBeGreaterThan(0);
    for (const body of firstChildRules) {
      expect(body).not.toMatch(/white-space\s*:\s*nowrap/);
    }
    expect(firstChildRules.join('\n')).toMatch(/min-width\s*:\s*[1-9]\d*(?:\.\d+)?(?:em|px)/);

    const itemRule = /(?:^|\n)\.bom-tree\s+\.bom-item\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(itemRule).toContain('display: flex');
    expect(itemRule).toContain('align-items: flex-start');
    expect(itemRule).toContain('min-width: 0');

    const labelRule = /(?:^|\n)\.bom-tree\s+\.bom-item-label\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(labelRule).toContain('min-width: 0');
    expect(labelRule).toContain('overflow-wrap: anywhere');

    const caretRule = /(?:^|\n)\.bom-tree\s+\.bom-caret\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(caretRule).toContain('flex: none');

    const numRule = /(?:^|\n)\.bom-tree\s+th\.num,\s*\.bom-tree\s+td\.num\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(numRule).toContain('white-space: nowrap');
  });
});
