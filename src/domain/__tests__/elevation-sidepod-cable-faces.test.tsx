import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceDefinition, PortFace } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { ViewFilter } from '../design/device-filter';
import { newSideElement, onFace } from '../rack/side-elements';
import type { RackTemplate } from '../rack/types';
import { rackGeometry } from '../../drawing/rack-geometry';
import { cableGutter, cableLinks, endpointFace, LANE_MIN, routeCables } from '../../features/designer/cable-routes';
import { RackElevation } from '../../features/designer/rack-elevation';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

describe('Rack Designer Elevation cable face routing for sidepod (`faces: both`) endpoints', () => {
  it('draws rear-only sidepod runs only on REAR and cross-face rail-to-sidepod runs on both FRONT and REAR across DevicesModule, DesignerModule, and Export SVG', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DevicesModule }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/devices/devices-module'),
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
    useAppStore.getState().setTab('devices');

    act(() => {
      root.render(<DevicesModule />);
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
      expect(lbl, `Expected label "${labelText}"`).toBeDefined();
      const sel = lbl!.querySelector('select')!;
      const opt = sel.options.find(optionPredicate);
      expect(opt, `Expected option in "${labelText}"`).toBeDefined();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
      sel.dispatch('change', { bubbles: true });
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
      act(() => {
        const inp = getInput();
        if (!inp.type) inp.type = 'text';
        inp.focus();
        (inp as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker?.setValue('');
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(inp, value);
        inp.dispatch('input', { bubbles: true });
      });
      act(() => {
        getInput().blur();
      });
    };

    // 1. In `Devices`: create `+ New` -> `Patch / Fiber Housing` -> `2RU 48x MPO-8 Sidepod Panel` (`Sidepod Patch Panel`, `2` RU,
    //    `MPO-8` pass-through taking `Female (unpinned)` on both Front and Rear).
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      const patchItem = doc.body.queryAll(
        (el) => el.classList.contains('menu-item') && el.textContent.startsWith('Patch / Fiber Housing'),
      )[0]!;
      patchItem.click();
    });
    setInputByLabel('Name', '2RU 48x MPO-8 Sidepod Panel', container.querySelector('.inspector')!);
    act(() => {
      setSelectByLabel('Category', (o) => o.textContent.trim() === 'Sidepod Patch Panel', container.querySelector('.inspector')!);
    });
    setInputByLabel('Height', '2', container.querySelector('.inspector')!);
    act(() => {
      const mpoDetails = container.queryAll(
        (el) => el.tagName === 'DETAILS' && el.textContent.includes('MPO'),
      )[0]!;
      mpoDetails.open = true;
      mpoDetails.dispatch('toggle', { bubbles: false });
    });
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Form factor', (o) => o.value === 'MPO-8', mpoDetails);
    });
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Takes cable connector', (o) => o.value === 'female', mpoDetails);
    });
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Other face takes', (o) => o.value === 'female', mpoDetails);
    });

    // 2. Switch to `Rack Designer`, create a design on `Network Rack 48RU (w/ Sidepods)`.
    useAppStore.getState().setTab('designer');
    act(() => {
      root.render(<DesignerModule />);
    });
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 48RU (w/ Sidepods)');
    });
    act(() => {
      clickButton('Create');
    });

    // 3. Place `2RU 48x MPO-8 Sidepod Panel` twice (`SPP1` in `Sidepod L, slot 1`, `SPP2` in `Sidepod R, slot 1`)
    //    and `2RU 144x MPO-8 Fiber Housing` (`PP1` on `Front`), setting `PP1` `Bottom unit` = `47`.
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
    act(() => {
      const inspector = container.querySelector('.inspector')!;
      clickButton('Device', inspector);
    });
    setInputByLabel('Bottom unit', '47', container.querySelector('.inspector')!);

    // 4. Switch to `Cables` tab and add Run 1 (rear-only sidepod run) and Run 2 (cross-face rail-to-sidepod run).
    act(() => {
      const cablesTab = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'),
      )[0]!;
      cablesTab.click();
    });

    // Run 1: `SPP1 mpo-r/1` (`Rear`) -> `SPP2 mpo-r/1` (`Rear`), `Right side`
    act(() => {
      clickButton('+ Cable', container.querySelector('.inspector')!);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Cable', (o) => o.textContent.includes('MPO-8F to MPO-8F SMF patch (8F, Type B)'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('A device', (o) => o.textContent.startsWith('SPP1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('B device', (o) => o.textContent.startsWith('SPP2 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Route', (o) => o.value === 'right', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      const portSelects = openCard.queryAll(
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port',
      );
      const aPort = portSelects[0]!.querySelector('select')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(aPort, 'mpo-r/1');
      aPort.dispatch('change', { bubbles: true });
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      const portSelects = openCard.queryAll(
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port',
      );
      const bPort = portSelects[1]!.querySelector('select')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(bPort, 'mpo-r/1');
      bPort.dispatch('change', { bubbles: true });
    });

    const getFacePanel = (face: PortFace): FakeElement => {
      const svg = container.querySelector('.drawing')!;
      const panels = svg.childNodes.filter(
        (n): n is FakeElement => n instanceof FakeElement && n.tagName.toLowerCase() === 'g',
      );
      const match = panels.find((g) =>
        g.queryAll((el) => el.tagName.toLowerCase() === 'text' && el.textContent.endsWith(` — ${face}`)).length > 0,
      );
      expect(match, `Expected ${face} elevation panel`).toBeDefined();
      return match!;
    };

    const getPanelHitTitles = (face: PortFace): string[] =>
      getFacePanel(face)
        .queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent')
        .map((p) => p.textContent);

    const getSelectedPathsOnFace = (face: PortFace): FakeElement[] =>
      getFacePanel(face).queryAll(
        (el) => el.tagName === 'path' && el.getAttribute('stroke-width') === '1.75',
      );

    const getSelectionCasingsOnFace = (face: PortFace): FakeElement[] =>
      getFacePanel(face).queryAll(
        (el) =>
          el.tagName === 'path' &&
          el.getAttribute('stroke') === 'var(--canvas-selection)' &&
          el.getAttribute('stroke-width') === '3',
      );

    // Run 1 (`SPP1 mpo-r/1 -> SPP2 mpo-r/1`) is rear-only: drawn and highlighted ONLY on REAR, omitted from FRONT.
    expect(container.textContent).not.toContain('problem');
    expect(getPanelHitTitles('front')).toEqual([]);
    expect(getSelectedPathsOnFace('front')).toHaveLength(0);
    expect(getSelectionCasingsOnFace('front')).toHaveLength(0);
    expect(getPanelHitTitles('rear')).toEqual([
      'SPP1 ↔ SPP2 · 1 cable · right side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);
    expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
    expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

    // Run 2: `PP1 fc1/1` (`Front`) -> `SPP1 mpo-r/2` (`Rear`), `Left side`
    act(() => {
      clickButton('+ Cable', container.querySelector('.inspector')!);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Cable', (o) => o.textContent.includes('MPO-8F to MPO-8F SMF patch (8F, Type B)'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('A device', (o) => o.textContent.startsWith('PP1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('B device', (o) => o.textContent.startsWith('SPP1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Route', (o) => o.value === 'left', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      const portSelects = openCard.queryAll(
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port',
      );
      const aPort = portSelects[0]!.querySelector('select')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(aPort, 'fc1/1');
      aPort.dispatch('change', { bubbles: true });
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      const portSelects = openCard.queryAll(
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port',
      );
      const bPort = portSelects[1]!.querySelector('select')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(bPort, 'mpo-r/2');
      bPort.dispatch('change', { bubbles: true });
    });

    expect(container.textContent).not.toContain('problem');

    // With Run 2 selected:
    // - FRONT draws and highlights ONLY `SPP1 ↔ PP1` (`SPP1 ↔ SPP2` is absent from FRONT).
    // - REAR draws BOTH `SPP1 ↔ PP1` (highlighted) and `SPP1 ↔ SPP2` (dimmed).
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

    // Selecting Run 1 on `REAR` highlights `SPP1 ↔ SPP2` on `REAR` only, with zero selection casings on `FRONT`.
    act(() => {
      const rearRun1Hit = getFacePanel('rear').queryAll(
        (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent' && el.textContent.startsWith('SPP1 ↔ SPP2'),
      )[0]!;
      rearRun1Hit.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    expect(getSelectionCasingsOnFace('front')).toHaveLength(0);
    expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

    // 5. Export standalone SVG and verify FRONT has 1 route (`SPP1 ↔ PP1`) and REAR has 2 routes (`SPP1 ↔ PP1` and `SPP1 ↔ SPP2`).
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
    proto.querySelectorAll = function querySelectorAll(this: FakeElement, sel: string) {
      return this.queryAll((node: FakeElement) => node.matchesSelector(sel));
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
      act(() => {
        clickButton('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const xml = await exportedBlobs[0]!.text();
      expect((xml.match(/SPP1 ↔ SPP2 · 1 cable · right side/g) ?? [])).toHaveLength(1);
      expect((xml.match(/SPP1 ↔ PP1 · 1 cable · left side/g) ?? [])).toHaveLength(2);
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

    expect(errSpy).not.toHaveBeenCalled();
  });

  it('resolves bound, unbound (`Port: any`), over-capacity, hairpin, single-face holder, and gutter faces for side-mounted devices', () => {
    const passThroughSidepodPanel: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('spp-dual'),
      name: '2RU Pass-Through Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        {
          id: 'mpo',
          label: 'MPO',
          role: 'data',
          formFactor: 'MPO-8',
          count: 4,
          speedGbps: 0,
          lanes: 8,
          face: 'front',
          rows: 1,
          breakoutModes: [],
          cableGender: 'male',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        },
      ],
    };

    const symmetricSidepodPanel: DeviceDefinition = {
      ...passThroughSidepodPanel,
      id: 'spp-sym',
      name: '2RU Symmetric Sidepod Panel',
      ports: [
        {
          ...passThroughSidepodPanel.ports[0]!,
          count: 1,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        },
      ],
    };

    const rearOnlySidepodPanel: DeviceDefinition = {
      ...passThroughSidepodPanel,
      id: 'spp-rear-only',
      name: '2RU Rear-Only Sidepod Panel',
      ports: [
        {
          id: 'rmpo',
          label: 'Rear MPO',
          role: 'data',
          formFactor: 'MPO-8',
          count: 4,
          speedGbps: 0,
          lanes: 8,
          face: 'rear',
          rows: 1,
          breakoutModes: [],
          cableGender: 'female',
        },
      ],
    };

    const baseSidepodRack = SHIPPED_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const multiSlotSidepodRack: RackTemplate = {
      ...structuredClone(baseSidepodRack),
      id: 'custom-48ru-sidepods-and-holder',
      sideElements: [
        ...baseSidepodRack.sideElements.map((e) =>
          e.id.startsWith('sidepod-')
            ? {
                ...e,
                slots: Array.from({ length: 16 }, (_, i) => ({ position: 47 - 2 * i, units: 2 })),
              }
            : e,
        ),
        newSideElement('holder-l', 'patch-panel-holder', 'left', baseSidepodRack),
      ],
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, passThroughSidepodPanel, symmetricSidepodPanel, rearOnlySidepodPanel],
      racks: [multiSlotSidepodRack],
    });
    const rack = lib.racks.get(multiSlotSidepodRack.id)!;
    const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
    const rackRear = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) };
    const geoFront = rackGeometry(rackFront, 34);
    const geoRear = rackGeometry(rackRear, 34);

    // 1. `endpointFace` resolves `faces: 'both'` sidepod ports to their port group face, single-face `Port: any` devices
    //    to their sole port face, and single-face side elements (`pdu-bay`: rear, `patch-panel-holder`: front) to the element face.
    const d1 = newDesign('d1', 'Sidepod Rack', rack.id);
    d1.placements.push(
      newPlacement('sppL', passThroughSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      newPlacement('sppR', passThroughSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
      newPlacement('sppRearOnly', rearOnlySidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-l', slot: 2 }),
      newPlacement('ppRail', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 47, face: 'front' }),
      newPlacement('ppRearMount', 'fiber-housing-2ru-144xmpo8', 'PP2', { kind: 'rack', position: 45, face: 'rear' }),
      newPlacement('ppHolder', 'fiber-housing-2ru-144xmpo8', 'PP3', { kind: 'side', elementId: 'holder-l', slot: 1 }),
      newPlacement('pduL', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
    );

    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: 'mpo/1' })).toBe('front');
    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: 'mpo-r/1' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: '' })).toBeUndefined();
    expect(endpointFace(lib, d1, { placementId: 'sppRearOnly', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'ppHolder', portRef: 'rc1/1' })).toBe('front');
    expect(endpointFace(lib, d1, { placementId: 'pduL', portRef: 'bank-a-c13/1' })).toBe('rear');

    // 2. Bound and `Port: any` runs on asymmetric sidepods, cross-face rail-to-sidepod, rear-mounted rail, and hairpins:
    d1.cables.push(
      // Rear-to-rear sidepod (`mpo-r` takes female, `mpo8-smf` has female ends)
      {
        id: 'rear-pods',
        mediaId: 'mpo8-smf',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'sppL', portRef: 'mpo-r/1' }],
        to: [{ placementId: 'sppR', portRef: 'mpo-r/1' }],
      },
      // Cross-face front-rail (`PP1 fc1/1` female) -> rear-sidepod (`SPP1 mpo-r/2` female)
      {
        id: 'front-rail-to-rear-pod',
        mediaId: 'mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'ppRail', portRef: 'fc1/1' }],
        to: [{ placementId: 'sppL', portRef: 'mpo-r/2' }],
      },
      // Cross-face rear-mounted rail (`PP2 rc1/1` faces FRONT because PP2 is rear-mounted; `PP2 fc1/1` faces REAR and takes female!) -> `SPP3 rmpo/1` (`rear`) vs `SPP2`
      {
        id: 'rear-mount-to-rear-pod',
        mediaId: 'mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'ppRearMount', portRef: 'fc1/1' }],
        to: [{ placementId: 'sppRearOnly', portRef: 'rmpo/1' }],
      },
      // Rear-only hairpin on `SPP2` (`mpo-r/2 <-> mpo-r/3`)
      {
        id: 'spp2-rear-hairpin',
        mediaId: 'mpo8-smf',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'sppR', portRef: 'mpo-r/2' }],
        to: [{ placementId: 'sppR', portRef: 'mpo-r/3' }],
      },
      // `Port: any` on `sppL` <-> `sppR` with female-ended `mpo8-smf`: only `mpo-r` (`rear`) takes female, so resolves rear-only!
      {
        id: 'pods-port-any-rear',
        mediaId: 'mpo8-smf',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'sppL', portRef: '' }],
        to: [{ placementId: 'sppR', portRef: '' }],
      },
    );

    expect(designIssues(lib, d1).count).toBe(0);
    expect(routeCables(lib, d1, rack, geoFront, 'front').map((r) => r.link.runs.map((x) => x.id).join(',')).sort()).toEqual([
      'front-rail-to-rear-pod',
    ]);
    expect(
      routeCables(lib, d1, rack, geoRear, 'rear')
        .flatMap((r) => r.link.runs.map((x) => x.id))
        .sort(),
    ).toEqual([
      'front-rail-to-rear-pod',
      'pods-port-any-rear',
      'rear-mount-to-rear-pod',
      'rear-pods',
      'spp2-rear-hairpin',
    ]);

    // 3. Symmetric dual-face sidepod panel (`mpo/1` on front, `mpo-r/1` on rear):
    //    - front-to-front bound run stays on `['front']`
    //    - cross-face sidepod-to-sidepod run (`mpo/1 -> mpo-r/1`) draws on `['front', 'rear']`
    //    - `Port: any` spill onto rear keeps `['front', 'rear']` even when the front-consuming peer device is hidden by `ViewFilter`
    const dSym = newDesign('d-sym', 'Symmetric Sidepods', rack.id);
    dSym.placements.push(
      newPlacement('s1', symmetricSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      newPlacement('s2', symmetricSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
      newPlacement('ppA', 'fiber-housing-2ru-144xmpo8', 'PPA', { kind: 'rack', position: 47, face: 'front' }),
      newPlacement('ppB', 'fiber-housing-2ru-144xmpo8', 'PPB', { kind: 'rack', position: 45, face: 'front' }),
    );
    dSym.cables = [
      {
        id: 'front-pods',
        mediaId: 'mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 's1', portRef: 'mpo/1' }],
        to: [{ placementId: 's2', portRef: 'mpo/1' }],
      },
      {
        id: 'cross-pods',
        mediaId: 'mpo8-smf',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 's2', portRef: 'mpo-r/1' }],
        to: [{ placementId: 'ppA', portRef: 'fc1/1' }],
      },
      // `s1`'s sole front port `mpo/1` is already taken by `front-pods`, so `ppB fc1/1 -> s1 (Port: any)` spills onto `s1 mpo-r/1` (`rear`)!
      {
        id: 'spill-rear-pod',
        mediaId: 'mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'ppB', portRef: 'fc1/1' }],
        to: [{ placementId: 's1', portRef: '' }],
      },
    ];
    expect(designIssues(lib, dSym).count).toBe(0);
    expect(cableLinks(lib, dSym).map((l) => [l.runs[0]!.id, l.faces.join('+')]).sort()).toEqual([
      ['cross-pods', 'front+rear'],
      ['front-pods', 'front'],
      ['spill-rear-pod', 'front+rear'],
    ]);

    const hideS2: ViewFilter = { hiddenDevices: new Set(['s2']), hiddenCables: new Set() };
    expect(routeCables(lib, dSym, rack, geoFront, 'front', hideS2).map((r) => r.link.runs[0]!.id)).toEqual(['spill-rear-pod']);
    expect(routeCables(lib, dSym, rack, geoRear, 'rear', hideS2).map((r) => r.link.runs[0]!.id)).toEqual(['spill-rear-pod']);

    const symHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={dSym}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect((symHtml.match(/SPP1 ↔ SPP2 · 1 cable · left side/g) ?? [])).toHaveLength(1);
    expect((symHtml.match(/PPA ↔ SPP2 · 1 cable · right side/g) ?? [])).toHaveLength(2);
    expect((symHtml.match(/PPB ↔ SPP1 · 1 cable · left side/g) ?? [])).toHaveLength(2);

    // 4. Over-capacity / cross-rack-exhausted `Port: any` runs on sidepods fall back to candidate port-group faces:
    const dFaultyBase = {
      ...newDesign('d-faulty-pods', 'Faulty Sidepods', rack.id),
      placements: [
        newPlacement('sppL', passThroughSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('sppR', passThroughSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('ppRail', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 47, face: 'front' }),
      ],
    };
    const dFaulty = {
      ...dFaultyBase,
      crossRack: toggleCrossRack(
        dFaultyBase,
        [1, 2, 3, 4].map((i) => ({ placementId: 'sppL', portRef: `mpo-r/${i}` })),
        lib,
      ).crossRack,
      cables: [
        // Exhausted rear-only female MPO ports between `sppL` and `sppR` -> stays `['rear']`, never spills onto `FRONT`
        {
          id: 'over-rear-pods',
          mediaId: 'mpo8-smf',
          route: 'right' as const,
          quantity: 1,
          from: [{ placementId: 'sppL', portRef: '' }],
          to: [{ placementId: 'sppR', portRef: '' }],
        },
        // Exhausted cross-face run from `ppRail fc1/1` (`front`) to `sppL` (`Port: any`, compatible only on `mpo-r` `rear`) -> `['front', 'rear']`
        {
          id: 'over-cross-pod',
          mediaId: 'mpo8-smf',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'ppRail', portRef: 'fc1/1' }],
          to: [{ placementId: 'sppL', portRef: '' }],
        },
      ],
    };
    expect(designIssues(lib, dFaulty).cables.has('over-rear-pods')).toBe(true);
    expect(designIssues(lib, dFaulty).cables.has('over-cross-pod')).toBe(true);
    expect(routeCables(lib, dFaulty, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id)).toEqual(['over-cross-pod']);
    expect(routeCables(lib, dFaulty, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'over-cross-pod',
      'over-rear-pods',
    ]);

    // 5. `cableGutter` counts front-only sidepod links on `front` and rear-only sidepod links on `rear` without double-counting:
    const highDensitySym: DeviceDefinition = {
      ...symmetricSidepodPanel,
      id: 'spp-sym-16',
      ports: [{ ...symmetricSidepodPanel.ports[0]!, count: 16 }],
    };
    const libGutter = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, highDensitySym],
      racks: [multiSlotSidepodRack],
    });
    const dGutter = newDesign('d-gutter-pods', 'Gutter Sidepods', rack.id);
    dGutter.placements = [
      newPlacement('hubL', highDensitySym.id, 'HUB', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
    ];
    for (let i = 1; i <= 15; i++) {
      const pid = `sp${i}`;
      dGutter.placements.push(
        newPlacement(pid, highDensitySym.id, `SPP${i}`, { kind: 'side', elementId: 'sidepod-r', slot: i }),
      );
      dGutter.cables.push(
        {
          id: `f-${i}`,
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'hubL', portRef: `mpo/${i}` }],
          to: [{ placementId: pid, portRef: 'mpo/1' }],
        },
        {
          id: `r-${i}`,
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'hubL', portRef: `mpo-r/${i}` }],
          to: [{ placementId: pid, portRef: 'mpo-r/1' }],
        },
      );
    }
    expect(designIssues(libGutter, dGutter).count).toBe(0);
    expect(cableGutter(libGutter, dGutter, 34)).toBeCloseTo(10 + 15 * LANE_MIN, 5);
  });
});
