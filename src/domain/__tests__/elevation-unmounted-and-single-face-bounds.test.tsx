import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { RackElevation, estimateElevationTextWidth } from '../../features/designer/rack-elevation';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

function parseViewBox(raw: string | null): { x: number; y: number; width: number; height: number; right: number; bottom: number } {
  expect(raw, 'Expected viewBox attribute').toBeTruthy();
  const parts = raw!.trim().split(/\s+/).map(Number);
  expect(parts).toHaveLength(4);
  const [x = 0, y = 0, width = 0, height = 0] = parts;
  return { x, y, width, height, right: x + width, bottom: y + height };
}

describe('RackElevation unmounted callout card sizing and single-face warning/callout viewBox bounds', () => {
  it('encloses long unmounted device callout labels in two-face view and widens single-face viewBox + Export SVG for warnings and callouts', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/designer/designer-module'),
    ]);

    const prevApp = useAppStore.getState();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(container as unknown as Element);

    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      errSpy.mockRestore();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    useAppStore.getState().setProject(emptyProjectWithTestDevices());
    useAppStore.getState().setTab('designer');

    act(() => {
      root.render(<DesignerModule />);
    });

    const clickButton = (text: string, scope?: FakeElement) => {
      const target = (scope ?? container).queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === text,
      )[0];
      if (!target) {
        const available = (scope ?? container).queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent.trim());
        throw new Error(`Expected button "${text}", found: ${JSON.stringify(available)}`);
      }
      expect(target.disabled).toBe(false);
      target.click();
    };

    const setSelectByLabel = (labelText: string, optionPredicate: (opt: FakeElement) => boolean, scope?: FakeElement) => {
      const lbl = (scope ?? container).queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
            el.childNodes[0]?.textContent?.trim() === labelText),
      )[0];
      expect(lbl, `Expected select label "${labelText}"`).toBeDefined();
      const sel = lbl!.querySelector('select')!;
      const opt = sel.options.find(optionPredicate);
      expect(opt, `Expected option in "${labelText}"`).toBeDefined();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
      sel.dispatch('change', { bubbles: true });
    };

    // 1. Create a design on `Power Rack 48RU`.
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Power Rack 48RU');
    });
    act(() => {
      clickButton('Create');
    });

    // 2. Double-click palette items matching the repro:
    //    - 1x `15kW Power Shelf`
    //    - 1x `2RU 3-Phase PDU 34.6kW 415V 60A`
    //    - 4x `1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)`
    //    - 1x `48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)` (`SW1`)
    const paletteAdds: [string, number][] = [
      ['15kW Power Shelf', 1],
      ['2RU 3-Phase PDU 34.6kW 415V 60A', 1],
      ['1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)', 4],
      ['48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)', 1],
    ];
    for (const [itemName, count] of paletteAdds) {
      for (let i = 0; i < count; i++) {
        act(() => {
          const item = container.queryAll(
            (el) => el.classList.contains('palette-item') && el.textContent.includes(itemName),
          )[0];
          expect(item, `Expected palette item "${itemName}"`).toBeDefined();
          item!.dispatch('dblclick', { bubbles: true });
        });
      }
    }

    // 3. `SW1` is selected after placement; open `Device` tab and set `Bottom unit` to `48`.
    const inspector = () => container.querySelector('.inspector')!;
    act(() => {
      clickButton('Device', inspector());
    });
    act(() => {
      const bottomLabel = inspector().queryAll(
        (el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Bottom unit',
      )[0];
      expect(bottomLabel, 'Expected Bottom unit field').toBeDefined();
      const input = bottomLabel!.querySelector('input')!;
      input.focus();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, '48');
      input.dispatch('input', { bubbles: true });
      input.dispatch('change', { bubbles: true });
      input.blur();
    });

    // 4. Retarget `Rack template` from `Power Rack 48RU` to `Network Rack 42RU`.
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU', inspector());
    });

    const expectedUnmountedLabel =
      'SW1 · 48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar) — Does not fit (units 48-48 of 42)';
    const expectedBusbarWarn = '⚠ Max busbar power 29.60 kW exceeds supply capacity 15.00 kW';
    const expectedRatingWarn = '⚠ Max power 29.60 kW exceeds rack rating 17.30 kW';
    const expectedUnmountedHeading = '⚠ Unmounted devices (1) — click to select, move, or remove:';

    const getElevationSvg = () => container.querySelector('.canvas-scroll')!.querySelector('svg')!;

    // 5. Default two-face view (`Views 3/3 ▾`): unmounted card `<rect>` encloses the full 92-char label (no 440px cap).
    const vb2Face = parseViewBox(getElevationSvg().getAttribute('viewBox'));
    const unmountedGroup2Face = getElevationSvg().queryAll(
      (el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true',
    )[0]!;
    expect(unmountedGroup2Face).toBeDefined();
    const cardRect2Face = unmountedGroup2Face.querySelector('rect')!;
    const cardText2Face = unmountedGroup2Face.queryAll((el) => el.tagName === 'text')[1]!;
    expect(cardText2Face.textContent).toBe(expectedUnmountedLabel);

    const cardW2Face = Number(cardRect2Face.getAttribute('width'));
    const minCardTextW = estimateElevationTextWidth(expectedUnmountedLabel, 10, 600);
    // Chromium renders this string at ~482.6px (`x=8 -> right=490.6`), DejaVu Sans at ~567.2px; card must beat both + 16px padding.
    expect(cardW2Face).toBeGreaterThanOrEqual(minCardTextW + 16);
    expect(cardW2Face).toBeGreaterThan(500);
    expect(cardW2Face).toBeLessThanOrEqual(vb2Face.right - 10);

    // 6. Toggle `Views 3/3 ▾` -> uncheck `Rear` so only `Front` is shown (`Views 2/3 ▾`).
    const toggleViewCheckbox = (faceLabel: string) => {
      const viewsBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Views '),
      )[0]!;
      expect(viewsBtn).toBeDefined();
      act(() => {
        viewsBtn.click();
      });
      const menu = container.querySelector('.dropdown-menu')!;
      const row = menu.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === faceLabel)[0]!;
      expect(row, `Expected "${faceLabel}" checkbox in Views menu`).toBeDefined();
      const cb = row.querySelector('input')!;
      act(() => {
        cb.click();
      });
      // Close menu
      act(() => {
        viewsBtn.click();
      });
    };

    toggleViewCheckbox('Rear');
    expect(
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Views 2/3 ▾'),
    ).toHaveLength(1);

    const vb1FaceFront = parseViewBox(getElevationSvg().getAttribute('viewBox'));
    const unmountedGroup1Face = getElevationSvg().queryAll(
      (el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true',
    )[0]!;
    const cardRect1Face = unmountedGroup1Face.querySelector('rect')!;
    const cardW1Face = Number(cardRect1Face.getAttribute('width'));
    expect(cardW1Face).toBe(cardW2Face);
    // Single-face `viewBox` widens well past the 300px single-face rack panel so neither warnings nor unmounted card clip.
    expect(vb1FaceFront.right).toBeGreaterThanOrEqual(cardW1Face + 10);
    expect(vb1FaceFront.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
    expect(vb1FaceFront.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedUnmountedHeading, 10, 700) + 10);
    expect(Number(getElevationSvg().getAttribute('width'))).toBeCloseTo(vb1FaceFront.width * 1.4, 5);

    const allTexts1Face = getElevationSvg().queryAll((el) => el.tagName === 'text').map((t) => t.textContent);
    expect(allTexts1Face).toContain(expectedRatingWarn);
    expect(allTexts1Face).toContain(expectedBusbarWarn);
    expect(allTexts1Face).toContain(expectedUnmountedHeading);
    expect(allTexts1Face).toContain(expectedUnmountedLabel);

    // 7. Click `Export SVG` in single-face `Front` view and verify standalone SVG preserves widened bounds and full labels.
    const g = globalThis as Record<string, unknown>;
    const prevGetComputedStyle = g.getComputedStyle;
    const prevXmlSerializer = g.XMLSerializer;
    const proto = FakeElement.prototype as FakeElement & {
      cloneNode?: (deep?: boolean) => FakeElement;
      querySelectorAll?: (sel: string) => FakeElement[];
      viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
      remove?: () => void;
    };
    const prevClone = proto.cloneNode;
    const prevQsa = proto.querySelectorAll;
    const prevRemove = proto.remove;
    const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

    const serializeEl = (el: FakeElement): string => {
      const attrs: string[] = [];
      for (const name of ['xmlns', 'width', 'height', 'viewBox', 'transform', 'x', 'y', 'fill', 'stroke', 'stroke-width', 'data-unmounted']) {
        const v = el.getAttribute(name);
        if (v !== null) attrs.push(` ${name}="${v}"`);
      }
      if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
      const inner = el.childNodes
        .map((c: FakeNode) => (c instanceof FakeElement ? serializeEl(c) : c.nodeType === 3 ? c.textContent : ''))
        .join('');
      return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
    };
    const cloneEl = (el: FakeElement): FakeElement => {
      const copy = el.ownerDocument.createElementNS(el.namespaceURI, el.tagName);
      for (const name of ['xmlns', 'width', 'height', 'viewBox', 'transform', 'x', 'y', 'fill', 'stroke', 'stroke-width', 'data-export', 'data-unmounted']) {
        const v = el.getAttribute(name);
        if (v !== null) copy.setAttribute(name, v);
      }
      for (const c of el.childNodes) {
        if (c instanceof FakeElement) copy.appendChild(cloneEl(c));
        else if (c.nodeType === 3) copy.appendChild(el.ownerDocument.createTextNode(c.textContent));
      }
      return copy;
    };

    proto.cloneNode = function cloneNode(this: FakeElement, deep = false) {
      return deep ? cloneEl(this) : this.ownerDocument.createElementNS(this.namespaceURI, this.tagName);
    };
    proto.querySelectorAll = function querySelectorAll(this: FakeElement, sel: string) {
      return this.queryAll((el) => el.matchesSelector(sel));
    };
    proto.remove = function remove(this: FakeElement) {
      this.parentNode?.removeChild(this);
    };
    Object.defineProperty(proto, 'viewBox', {
      configurable: true,
      get(this: FakeElement) {
        const [x = 0, y = 0, width = 0, height = 0] = (this.getAttribute('viewBox') ?? '0 0 0 0').trim().split(/\s+/).map(Number);
        return { baseVal: { x, y, width, height } };
      },
    });
    g.getComputedStyle = () => ({ fontFamily: 'Inter, sans-serif', getPropertyValue: () => '#dc2626' });
    g.XMLSerializer = class {
      serializeToString(node: FakeElement): string {
        return serializeEl(node);
      }
    };

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:elevation-single-face';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      act(() => {
        clickButton('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const xml = await exportedBlobs[0]!.text();
      const exportedVbMatch = /<svg\b[^>]*viewBox="([^"]+)"/.exec(xml);
      const exportedVb = parseViewBox(exportedVbMatch?.[1] ?? null);
      expect(exportedVb.width).toBe(vb1FaceFront.width);
      expect(exportedVb.right).toBeGreaterThanOrEqual(cardW1Face + 10);
      expect(xml).toContain(`width="${Math.round(vb1FaceFront.width * 1.4)}"`);
      expect(xml).toContain(expectedBusbarWarn);
      expect(xml).toContain(expectedUnmountedLabel);
      expect(xml).not.toContain('var(--');
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = prevGetComputedStyle;
      if (prevXmlSerializer === undefined) delete g.XMLSerializer;
      else g.XMLSerializer = prevXmlSerializer;
      const mp = proto as unknown as Record<string, unknown>;
      if (prevClone === undefined) delete mp.cloneNode;
      else proto.cloneNode = prevClone;
      if (prevQsa === undefined) delete mp.querySelectorAll;
      else proto.querySelectorAll = prevQsa;
      if (prevRemove === undefined) delete mp.remove;
      else proto.remove = prevRemove;
      if (prevViewBoxDesc === undefined) delete mp.viewBox;
      else Object.defineProperty(proto, 'viewBox', prevViewBoxDesc);
    }

    // 8. Switch `Views` to single-face `Rear` (check `Rear`, uncheck `Front`), where `PDU bay L` shifts `originX = 54`.
    toggleViewCheckbox('Rear');
    toggleViewCheckbox('Front');
    const vb1FaceRear = parseViewBox(getElevationSvg().getAttribute('viewBox'));
    expect(vb1FaceRear.right).toBeGreaterThanOrEqual(54 + estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
    expect(vb1FaceRear.right).toBeGreaterThanOrEqual(cardW1Face + 10);

    // 9. Switch back to single-face `Front`, select unmounted `SW1` card, and click `Remove device` so only rack-wide
    //    warnings remain (`unmounted = []`): `viewBox` still widens past `320` so `15.00 kW` does not clip.
    toggleViewCheckbox('Front');
    toggleViewCheckbox('Rear');
    act(() => {
      const cardGroup = getElevationSvg()
        .queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')[0]!
        .queryAll((el) => el.tagName === 'g')[0]!;
      cardGroup.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    act(() => {
      clickButton('Remove device', inspector());
    });
    expect(
      getElevationSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true'),
    ).toHaveLength(0);
    const vbWarnOnly = parseViewBox(getElevationSvg().getAttribute('viewBox'));
    expect(vbWarnOnly.width).toBeGreaterThan(320);
    expect(vbWarnOnly.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);

    expect(errSpy).not.toHaveBeenCalled();
  });

  it('expands both unmountedCardW and two-face viewBox when an extra-long unmounted reason exceeds two-face panel width', () => {
    const baseSwitch = CATALOG_DEVICE_FIXTURES.find(
      (d) => d.name === '48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)',
    )!;
    expect(baseSwitch).toBeDefined();
    const longNamedSwitch = {
      ...baseSwitch,
      id: 'custom-long-mgmt-switch',
      name: '48x1G RJ45 + 4x100G QSFP28 Redundant OOB Management Switch (Busbar)',
    };
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, longNamedSwitch] });
    const design = newDesign('power-rack', 'Power Rack', 'power-rack-48ru', 'PWR');
    // Placed at unit 49 of a side-element-free 600mm 48RU rack (`panelsTotalW = 640`), producing a 109-char callout.
    design.placements.push(
      newPlacement('sw1', longNamedSwitch.id, 'SW1', { kind: 'rack', position: 49, face: 'front' }),
    );

    for (const faces of [['front', 'rear'] as const, ['front'] as const, ['rear'] as const]) {
      for (const showInfo of [true, false]) {
        const html = renderToStaticMarkup(
          <RackElevation
            lib={lib}
            design={design}
            faces={faces}
            showInfo={showInfo}
            onSelect={() => {}}
            onSelectCable={() => {}}
            onDropDevice={() => {}}
            onMove={() => {}}
          />,
        );
        const vbMatch = /viewBox="([^"]+)"/.exec(html);
        const vb = parseViewBox(vbMatch?.[1] ?? null);
        const expectedLabel =
          'SW1 · 48x1G RJ45 + 4x100G QSFP28 Redundant OOB Management Switch (Busbar) — Does not fit (units 49-49 of 48)';
        expect(html).toContain(expectedLabel);

        const unmountedRectMatch = /<g data-unmounted="true">[\s\S]*?<rect x="0" y="[^"]+" width="(\d+(?:\.\d+)?)"/.exec(html);
        expect(unmountedRectMatch).toBeTruthy();
        const cardW = Number(unmountedRectMatch![1]);
        expect(cardW).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedLabel, 10, 600) + 16);
        expect(cardW).toBeGreaterThan(640);
        expect(vb.right).toBeGreaterThanOrEqual(cardW + 10);

        for (const m of html.matchAll(/<rect\b([^>]*)(?:\/>|><\/rect>)/g)) {
          const attrs = m[1]!;
          const x = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const y = Number(/\by="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          expect(x).toBeGreaterThanOrEqual(vb.x);
          expect(x + w).toBeLessThanOrEqual(vb.right);
          expect(y).toBeGreaterThanOrEqual(vb.y);
          expect(y + h).toBeLessThanOrEqual(vb.bottom);
        }
      }
    }
  });
});
