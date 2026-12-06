import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PortFace } from '../domain/device/types';
import { DesignerModule } from '../features/designer/designer-module';
import { DevicesModule } from '../features/devices/devices-module';
import { device, portGroup, project } from '../test/builders';
import { FakeElement, type FakeNode } from '../test/dom';
import { click, clickButton, renderModule, setInputValue, setSelectValue } from '../test/ui';

describe('Sidepod elevation cable face routing across DevicesModule, DesignerModule, and SVG export', () => {
  it('draws rear-only sidepod runs only on REAR and cross-face rail-to-sidepod runs on both FRONT and REAR', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fiberHousing = device({
        id: 'fiber-housing-2ru',
        name: '2RU 144x MPO-8 Fiber Housing',
        category: 'patch-panel',
        height: { units: 2 },
        ports: [
          portGroup({
            id: 'fc1',
            label: 'Front C1',
            formFactor: 'MPO-8',
            count: 12,
            speedGbps: 0,
            lanes: 8,
            cableGender: 'female',
            passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
          }),
        ],
      });

      const view = await renderModule(<DevicesModule />, {
        project: project({ devices: [fiberHousing] }),
        tab: 'devices',
      });
      const { doc, container } = view;

      const setSelectByLabel = (
        labelText: string,
        optionPredicate: (opt: FakeElement) => boolean,
        scope?: FakeElement,
      ) => {
        const lbl = (scope ?? container).queryAll(
          (el) =>
            el.tagName === 'LABEL' &&
            (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
              el.childNodes[0]?.textContent?.trim() === labelText),
        )[0];
        expect(lbl, `Expected label "${labelText}"`).toBeDefined();
        const sel = lbl!.querySelector('select')!;
        const opt = sel.options.find(optionPredicate);
        expect(opt, `Expected option in "${labelText}"`).toBeDefined();
        setSelectValue(sel, opt!.value);
      };

      const setInputByLabel = (labelText: string, value: string, scope?: FakeElement) => {
        const getInput = () => {
          const lbl = (scope ?? container).queryAll(
            (el) =>
              el.tagName === 'LABEL' &&
              (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
                el.childNodes[0]?.textContent?.trim() === labelText),
          )[0];
          expect(lbl, `Expected input label "${labelText}"`).toBeDefined();
          return lbl!.querySelector('input')!;
        };
        const inp = getInput();
        act(() => {
          inp.focus();
        });
        setInputValue(inp, value);
        act(() => {
          getInput().blur();
        });
      };

      clickButton(container.querySelector('.sidebar-head')!, '+ New');
      click(
        doc.body.queryAll(
          (el) => el.classList.contains('menu-item') && el.textContent.startsWith('Patch / Fiber Housing'),
        )[0]!,
      );
      setInputByLabel('Name', '2RU 48x MPO-8 Sidepod Panel', container.querySelector('.inspector')!);
      setSelectByLabel('Category', (o) => o.textContent.trim() === 'Sidepod Patch Panel', container.querySelector('.inspector')!);
      setInputByLabel('Height', '2', container.querySelector('.inspector')!);

      act(() => {
        const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.textContent.includes('MPO'))[0]!;
        mpoDetails.open = true;
        mpoDetails.dispatch('toggle', { bubbles: false });
      });
      const openMpo = () => container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Form factor', (o) => o.value === 'MPO-8', openMpo());
      setSelectByLabel('Takes cable connector', (o) => o.value === 'female', openMpo());
      setSelectByLabel('Other face takes', (o) => o.value === 'female', openMpo());

      act(() => {
        view.getState().setTab('designer');
      });
      view.rerender(<DesignerModule />);

      clickButton(container.querySelector('.sidebar-head')!, '+ New');
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 48RU (w/ Sidepods)');
      clickButton(container, 'Create');

      for (const itemName of [
        '2RU 48x MPO-8 Sidepod Panel',
        '2RU 48x MPO-8 Sidepod Panel',
        '2RU 144x MPO-8 Fiber Housing',
      ]) {
        act(() => {
          const item = container.queryAll(
            (el) => el.classList.contains('palette-item') && el.textContent.includes(itemName),
          )[0];
          expect(item, `Expected palette item "${itemName}"`).toBeDefined();
          item!.dispatch('dblclick', { bubbles: true });
        });
      }
      clickButton(container.querySelector('.inspector')!, 'Device');
      setInputByLabel('Bottom unit', '47', container.querySelector('.inspector')!);

      click(
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'),
        )[0]!,
      );

      const addRun = (aPrefix: string, bPrefix: string, route: string, aPortVal: string, bPortVal: string) => {
        clickButton(container.querySelector('.inspector')!, '+ Cable');
        const openCard = () => container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
        setSelectByLabel('Cable', (o) => o.textContent.includes('MPO-8F to MPO-8F SMF patch (8F, Type B)'), openCard());
        setSelectByLabel('A device', (o) => o.textContent.startsWith(aPrefix), openCard());
        setSelectByLabel('B device', (o) => o.textContent.startsWith(bPrefix), openCard());
        setSelectByLabel('Route', (o) => o.value === route, openCard());
        const portSelects = () =>
          openCard().queryAll((el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port');
        setSelectValue(portSelects()[0]!.querySelector('select')!, aPortVal);
        setSelectValue(portSelects()[1]!.querySelector('select')!, bPortVal);
      };

      addRun('SPP1 ·', 'SPP2 ·', 'right', 'mpo-r/1', 'mpo-r/1');

      const getFacePanel = (face: PortFace): FakeElement => {
        const svg = container.querySelector('.drawing')!;
        const panels = svg.childNodes.filter(
          (n): n is FakeElement => n instanceof FakeElement && n.tagName.toLowerCase() === 'g',
        );
        const match = panels.find(
          (g) => g.queryAll((el) => el.tagName.toLowerCase() === 'text' && el.textContent.endsWith(` — ${face}`)).length > 0,
        );
        expect(match, `Expected ${face} elevation panel`).toBeDefined();
        return match!;
      };
      const getPanelHitTitles = (face: PortFace): string[] =>
        getFacePanel(face)
          .queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent')
          .map((p) => p.textContent);
      const getSelectedPathsOnFace = (face: PortFace): FakeElement[] =>
        getFacePanel(face).queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-width') === '1.75');
      const getSelectionCasingsOnFace = (face: PortFace): FakeElement[] =>
        getFacePanel(face).queryAll(
          (el) =>
            el.tagName === 'path' &&
            el.getAttribute('stroke') === 'var(--canvas-selection)' &&
            el.getAttribute('stroke-width') === '3',
        );

      expect(container.textContent).not.toContain('problem');
      expect(getPanelHitTitles('front')).toEqual([]);
      expect(getSelectedPathsOnFace('front')).toHaveLength(0);
      expect(getSelectionCasingsOnFace('front')).toHaveLength(0);
      expect(getPanelHitTitles('rear')).toEqual([
        'SPP1 ↔ SPP2 · 1 cable · right side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
      ]);
      expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
      expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

      addRun('PP1 ·', 'SPP1 ·', 'left', 'fc1/1', 'mpo-r/2');
      expect(container.textContent).not.toContain('problem');
      expect(getPanelHitTitles('front')).toEqual([
        'SPP1 ↔ PP1 · 1 cable · left side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
      ]);
      expect(getSelectedPathsOnFace('front')).toHaveLength(1);
      expect(getSelectionCasingsOnFace('front')).toHaveLength(1);
      expect(getPanelHitTitles('rear').sort()).toEqual([
        'SPP1 ↔ PP1 · 1 cable · left side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
        'SPP1 ↔ SPP2 · 1 cable · right side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
      ]);
      expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
      expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);
      expect(
        getFacePanel('rear').queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-opacity') === '0.12'),
      ).toHaveLength(1);

      act(() => {
        const rearRun1Hit = getFacePanel('rear').queryAll(
          (el) =>
            el.tagName === 'path' &&
            el.getAttribute('stroke') === 'transparent' &&
            el.textContent.startsWith('SPP1 ↔ SPP2'),
        )[0]!;
        rearRun1Hit.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      expect(getSelectionCasingsOnFace('front')).toHaveLength(0);
      expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

      const g = globalThis as Record<string, unknown>;
      const prevGetComputedStyle = g.getComputedStyle;
      const prevXmlSerializer = g.XMLSerializer;
      const proto = FakeElement.prototype as FakeElement & {
        cloneNode?: (deep?: boolean) => FakeElement;
        viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
        remove?: () => void;
      };
      const prevClone = proto.cloneNode;
      const prevRemove = proto.remove;
      const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

      const serializeEl = (el: FakeElement): string => {
        const attrs: string[] = [];
        for (const name of ['xmlns', 'width', 'height', 'viewBox', 'transform', 'd', 'fill', 'stroke', 'stroke-width']) {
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
        for (const name of ['xmlns', 'width', 'height', 'viewBox', 'transform', 'd', 'fill', 'stroke', 'stroke-width', 'data-export']) {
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
      g.getComputedStyle = () => ({ fontFamily: 'Inter, sans-serif', getPropertyValue: () => '#2563eb' });
      g.XMLSerializer = class {
        serializeToString(node: FakeElement): string {
          return serializeEl(node);
        }
      };

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:sidepod-elevation';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

      try {
        clickButton(container, 'Export SVG');
        expect(exportedBlobs).toHaveLength(1);
        const xml = await exportedBlobs[0]!.text();
        expect(xml.match(/SPP1 ↔ SPP2 · 1 cable · right side/g) ?? []).toHaveLength(1);
        expect(xml.match(/SPP1 ↔ PP1 · 1 cable · left side/g) ?? []).toHaveLength(2);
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
        if (prevRemove === undefined) delete mp.remove;
        else proto.remove = prevRemove;
        if (prevViewBoxDesc === undefined) delete mp.viewBox;
        else Object.defineProperty(proto, 'viewBox', prevViewBoxDesc);
      }

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
