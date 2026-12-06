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
import { onFace } from '../rack/side-elements';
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

describe('Rack Designer Elevation cable face routing for unbound (`Port: any`) endpoints', () => {
  it('draws rear-only `Port: any` power runs only on REAR and cross-face `Port: any` runs on both FRONT and REAR in DesignerModule', async () => {
    const { doc, container } = installFakeDom();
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
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === labelText,
      )[0];
      expect(lbl, `Expected label "${labelText}"`).toBeDefined();
      const sel = lbl!.querySelector('select')!;
      const opt = sel.options.find(optionPredicate);
      expect(opt, `Expected option in "${labelText}"`).toBeDefined();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
      sel.dispatch('change', { bubbles: true });
    };

    // 1. Create `Compute Rack` (`CR`) on `Network Rack 42RU`.
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      const nameInput = container
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Name')[0]!
        .querySelector('input')!;
      nameInput.focus();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(nameInput, 'Compute Rack');
      nameInput.dispatch('input', { bubbles: true });
    });
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');
    });
    act(() => {
      clickButton('Create');
    });

    // 2. Place `8RU 8-GPU Server (4x800G OSFP)` (`SRV1`), `2RU 3-Phase PDU 34.6kW 415V 60A` (`PDU1`),
    //    and `48x1G RJ45 + 4x100G QSFP28 Management Switch` (`SW1`).
    for (const itemName of [
      '8RU 8-GPU Server (4x800G OSFP)',
      '2RU 3-Phase PDU 34.6kW 415V 60A',
      '48x1G RJ45 + 4x100G QSFP28 Management Switch',
    ]) {
      act(() => {
        const item = container.queryAll(
          (el) => el.classList.contains('palette-item') && el.textContent.includes(itemName),
        )[0];
        expect(item, `Expected palette item "${itemName}"`).toBeDefined();
        item!.dispatch('dblclick', { bubbles: true });
      });
    }

    // 3. Switch to `Cables` tab, click `+ Cable`, configure Run 1:
    //    `C19-C20 power cord`, `A = PDU1 (Port: any)`, `B = SRV1 (Port: any)`, `Quantity = 2`, `Route = Left side`.
    act(() => {
      const cablesTab = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'),
      )[0]!;
      cablesTab.click();
    });
    act(() => {
      clickButton('+ Cable', container.querySelector('.inspector')!);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Cable', (o) => o.value === 'power-c19-c20', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('A device', (o) => o.textContent.startsWith('PDU1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('B device', (o) => o.textContent.startsWith('SRV1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Route', (o) => o.value === 'left', openCard);
      const qtyInput = openCard
        .queryAll((el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Quantity')[0]!
        .querySelector('input')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(qtyInput, '2');
      qtyInput.dispatch('input', { bubbles: true });
    });

    expect(container.textContent).toContain('PDU1 → SRV1 · left · ×2');
    expect(container.textContent).not.toContain('problem');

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

    // Run 1 (`PDU1 -> SRV1 · left · ×2`, `Port: any`) is rear-only: drawn & highlighted ONLY on REAR, never on FRONT.
    expect(getPanelHitTitles('front')).toEqual([]);
    expect(getSelectedPathsOnFace('front')).toHaveLength(0);
    expect(getSelectionCasingsOnFace('front')).toHaveLength(0);

    expect(getPanelHitTitles('rear')).toEqual([
      'SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord',
    ]);
    expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
    expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

    // 4. Add Run 2: `Cat6A patch`, `A = SW1 copper/1` (`FRONT`), `B = SRV1 Port: any` (`bmc/1` on `REAR`), `Right side`.
    act(() => {
      clickButton('+ Cable', container.querySelector('.inspector')!);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Cable', (o) => o.value === 'cat6a', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('A device', (o) => o.textContent.startsWith('SW1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      const portSelects = openCard.queryAll(
        (el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent?.trim() === 'Port',
      );
      const aPortSel = portSelects[0]!.querySelector('select')!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(aPortSel, 'copper/1');
      aPortSel.dispatch('change', { bubbles: true });
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('B device', (o) => o.textContent.startsWith('SRV1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Route', (o) => o.value === 'right', openCard);
    });

    expect(container.textContent).toContain('SW1 copper/1 → SRV1 · right · ×1');
    expect(container.textContent).not.toContain('problem');

    // Run 2 (`SW1 copper/1 -> SRV1 Port: any`) crosses FRONT to REAR: drawn and highlighted on BOTH faces,
    // while Run 1 (`PDU1 <-> SRV1`) stays ONLY on REAR (and is dimmed while Run 2 is selected).
    expect(getPanelHitTitles('front')).toEqual([
      'SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch',
    ]);
    expect(getSelectedPathsOnFace('front')).toHaveLength(1);
    expect(getSelectionCasingsOnFace('front')).toHaveLength(1);

    expect(getPanelHitTitles('rear').sort()).toEqual([
      'SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord',
      'SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch',
    ]);
    expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
    expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);
    expect(
      getFacePanel('rear').queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-opacity') === '0.12'),
    ).toHaveLength(1);

    // 5. Export standalone SVG and verify FRONT has 1 cable route (`SRV1 <-> SW1`) and REAR has both (`SRV1 <-> PDU1` and `SRV1 <-> SW1`).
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
    g.getComputedStyle = () => ({ fontFamily: 'Inter, sans-serif', getPropertyValue: () => '#2563eb' });
    g.XMLSerializer = class {
      serializeToString(node: FakeElement): string {
        return serializeEl(node);
      }
    };

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:elevation-port-any';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      act(() => {
        clickButton('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const xml = await exportedBlobs[0]!.text();
      expect((xml.match(/SRV1 ↔ PDU1 · 2 cables · left side/g) ?? [])).toHaveLength(1);
      expect((xml.match(/SRV1 ↔ SW1 · 1 cable · right side/g) ?? [])).toHaveLength(2);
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

    void doc;
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('resolves faces, channel gutters, filters, dual-face allocations, stacked copy overflow, and over-capacity fallbacks for `Port: any` runs', () => {
    const dualFaceMgmtServer: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'server')!.build('dual-face-mgmt-srv'),
      name: '2RU Dual-Face Mgmt Server',
      height: { units: 2, system: 'RU' },
      depthMm: 800,
      psus: { count: 2, inlet: 'C14', ratedW: 800 },
      ports: [
        {
          id: 'fmgmt',
          label: 'FRONT MGMT',
          role: 'mgmt',
          formFactor: 'RJ45',
          count: 1,
          speedGbps: 1,
          lanes: 1,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
        {
          id: 'rmgmt',
          label: 'REAR MGMT',
          role: 'mgmt',
          formFactor: 'RJ45',
          count: 1,
          speedGbps: 1,
          lanes: 1,
          face: 'rear',
          rows: 1,
          breakoutModes: [],
        },
      ],
    };

    const onePortTray: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'server')!.build('one-port-tray'),
      name: '1RU Single-RJ45 Compute Tray',
      repeatable: true,
      height: { units: 1, system: 'RU' },
      depthMm: 750,
      psus: { count: 1, inlet: 'C14', ratedW: 600 },
      ports: [
        {
          id: 'nic',
          label: 'NIC',
          role: 'data',
          formFactor: 'RJ45',
          count: 1,
          speedGbps: 10,
          lanes: 1,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, dualFaceMgmtServer, onePortTray],
    });
    const rack = lib.racks.get('network-42ru-600')!;
    const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
    const rackRear = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) };
    const geoFront = rackGeometry(rackFront, 34);
    const geoRear = rackGeometry(rackRear, 34);

    // 1. Single-face devices (`PDU1`, `SRV1`) report `'rear'` on `endpointFace` even with `portRef === ''`,
    //    front-only multi-cord `Port: any` runs between switches stay off `REAR` (even when switches have rear PSUs),
    //    and rear-mounted switches flip `Port: any` faces accurately.
    const d1 = newDesign('d1', 'Rack 1', rack.id);
    d1.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 10, face: 'front' }),
      newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      newPlacement('sw2', 'switch-48x1g-4x100g-mgmt', 'SW2', { kind: 'rack', position: 22, face: 'front' }),
      newPlacement('swRear', 'switch-48x1g-4x100g-mgmt', 'SW3', { kind: 'rack', position: 24, face: 'rear' }),
    );
    expect(endpointFace(lib, d1, { placementId: 'srv1', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'pdu1', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'sw1', portRef: '' })).toBeUndefined();

    d1.cables.push(
      // Rear-only C19-C20 x2 (`Port: any` on both ends)
      {
        id: 'pwr',
        mediaId: 'power-c19-c20',
        route: 'left',
        quantity: 2,
        from: [{ placementId: 'pdu1', portRef: '' }],
        to: [{ placementId: 'srv1', portRef: '' }],
      },
      // Front-only Cat6A x4 between SW1 & SW2 (both switches also have rear C14 PSU ghosts)
      {
        id: 'sw-trunk',
        mediaId: 'cat6a',
        route: 'left',
        quantity: 4,
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'sw2', portRef: '' }],
      },
      // Cross-face Cat6A from front SW1 `copper/1` -> rear-mounted SW3 `Port: any` (whose `copper` faces `rear`!)
      {
        id: 'sw-rear-cross',
        mediaId: 'cat6a',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: 'copper/1' }],
        to: [{ placementId: 'swRear', portRef: '' }],
      },
      // Rear-only same-device `Port: any` loopback on SRV1 (`be/1 <-> be/2`)
      {
        id: 'srv-loop',
        mediaId: 'dac-800g',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'srv1', portRef: '' }],
        to: [{ placementId: 'srv1', portRef: '' }],
      },
    );

    expect(designIssues(lib, d1).count).toBe(0);
    expect(routeCables(lib, d1, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'sw-rear-cross',
      'sw-trunk',
    ]);
    expect(routeCables(lib, d1, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'pwr',
      'srv-loop',
      'sw-rear-cross',
    ]);

    // 2. Dual-face device (`fmgmt/1` on front, `rmgmt/1` on rear):
    //    - `Quantity: 1` `Port: any` allocates `fmgmt/1` (`front`) when free -> `['front']`.
    //    - When `swA` consumes `fmgmt/1`, `swB` (`Port: any`) allocates `rmgmt/1` (`rear`) -> `['front', 'rear']`,
    //      and hiding `swA` via `ViewFilter` keeps `swB` on `['front', 'rear']` without re-resolving onto `fmgmt/1`!
    let dDual = newDesign('d-dual', 'Dual Face Rack', rack.id);
    dDual.placements.push(
      newPlacement('dual', dualFaceMgmtServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('swA', 'switch-48x1g-4x100g-mgmt', 'SWA', { kind: 'rack', position: 10, face: 'front' }),
      newPlacement('swB', 'switch-48x1g-4x100g-mgmt', 'SWB', { kind: 'rack', position: 12, face: 'front' }),
    );
    dDual.cables = [
      {
        id: 'c-single',
        mediaId: 'cat6a',
        route: 'right',
        quantity: 1,
        from: [{ placementId: 'swB', portRef: 'copper/1' }],
        to: [{ placementId: 'dual', portRef: '' }],
      },
    ];
    expect(cableLinks(lib, dDual).map((l) => [l.runs[0]!.id, l.faces.join('+')])).toEqual([['c-single', 'front']]);

    dDual = {
      ...dDual,
      cables: [
        {
          id: 'c-front-bound',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'swA', portRef: 'copper/1' }],
          to: [{ placementId: 'dual', portRef: 'fmgmt/1' }],
        },
        {
          id: 'c-spills-rear',
          mediaId: 'cat6a',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'swB', portRef: 'copper/1' }],
          to: [{ placementId: 'dual', portRef: '' }],
        },
      ],
    };
    expect(cableLinks(lib, dDual).map((l) => [l.runs[0]!.id, l.faces.join('+')]).sort()).toEqual([
      ['c-front-bound', 'front'],
      ['c-spills-rear', 'front+rear'],
    ]);

    const hideSwA: ViewFilter = { hiddenDevices: new Set(['swA']), hiddenCables: new Set() };
    expect(routeCables(lib, dDual, rack, geoFront, 'front', hideSwA).map((r) => r.link.runs[0]!.id)).toEqual(['c-spills-rear']);
    expect(routeCables(lib, dDual, rack, geoRear, 'rear', hideSwA).map((r) => r.link.runs[0]!.id)).toEqual(['c-spills-rear']);

    const filteredElevHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={dDual}
        filter={hideSwA}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect((filteredElevHtml.match(/SRV1 ↔ SWB · 1 cable · right side/g) ?? [])).toHaveLength(2);

    // 3. Over-capacity / cross-rack-exhausted `Port: any` runs still resolve to the physical face(s) of compatible ports:
    const dFaulty = {
      ...newDesign('d-faulty', 'Faulty Rack', rack.id),
      placements: [
        newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    };
    const dFaultyCross = {
      ...dFaulty,
      crossRack: toggleCrossRack(
        dFaulty,
        [
          { placementId: 'srv1', portRef: 'bmc/1' },
          { placementId: 'srv1', portRef: 'lom/1' },
        ],
        lib,
      ).crossRack,
      cables: [
        // Over-capacity power cord (`quantity: 10` > 6 PSUs on SRV1) -> still rear-only (`['rear']`)
        {
          id: 'over-pwr',
          mediaId: 'power-c19-c20',
          route: 'left' as const,
          quantity: 10,
          from: [{ placementId: 'pdu1', portRef: '' }],
          to: [{ placementId: 'srv1', portRef: '' }],
        },
        // Exhausted RJ45 ports on SRV1 (`bmc/1` & `lom/1` marked cross-rack) -> still cross-face (`['front', 'rear']`)
        {
          id: 'exhausted-mgmt',
          mediaId: 'cat6a',
          route: 'right' as const,
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'copper/1' }],
          to: [{ placementId: 'srv1', portRef: '' }],
        },
      ],
    };
    expect(designIssues(lib, dFaultyCross).cables.has('over-pwr')).toBe(true);
    expect(designIssues(lib, dFaultyCross).cables.has('exhausted-mgmt')).toBe(true);
    expect(routeCables(lib, dFaultyCross, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id)).toEqual(['exhausted-mgmt']);
    expect(routeCables(lib, dFaultyCross, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'exhausted-mgmt',
      'over-pwr',
    ]);

    // 4. `Repeat > 1` stack overflow on `Port: any` (`quantity: 2` across 2 single-NIC copies) includes both physical instances:
    const dStack = newDesign('d-stack', 'Stack Rack', rack.id);
    const tray = newPlacement('tray', onePortTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    tray.repeat = 2;
    dStack.placements.push(
      tray,
      newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
    );
    dStack.cables.push({
      id: 'stack-any',
      mediaId: 'cat6a',
      route: 'left',
      quantity: 2,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'tray', portRef: '' }],
    });
    expect(cableLinks(lib, dStack)).toMatchObject([
      {
        placementIds: ['sw1', 'tray', 'tray@2'],
        faces: ['front'],
      },
    ]);
    expect(routeCables(lib, dStack, rack, geoRear, 'rear')).toHaveLength(0);
    expect(routeCables(lib, dStack, rack, geoFront, 'front')[0]!.paths).toHaveLength(4);

    // 5. `cableGutter` counts front-only links and rear-only `Port: any` links on their own faces instead of summing both onto FRONT:
    const dGutter = newDesign('d-gutter', 'Gutter Rack', 'network-48ru-600');
    const topSw = newPlacement('topSw', 'switch-48x1g-4x100g-mgmt', 'TOR', { kind: 'rack', position: 48, face: 'front' });
    const rearPdu = newPlacement('pdu', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 });
    dGutter.placements.push(topSw, rearPdu);
    for (let i = 1; i <= 12; i++) {
      const id = `n${i}`;
      dGutter.placements.push(
        newPlacement(id, 'switch-48x1g-4x100g-mgmt', `N${i}`, { kind: 'rack', position: i, face: 'front' }),
      );
      // 12 front-only links on `left`
      dGutter.cables.push({
        id: `f-${i}`,
        mediaId: 'cat6a',
        route: 'left',
        quantity: 2,
        from: [{ placementId: 'topSw', portRef: '' }],
        to: [{ placementId: id, portRef: '' }],
      });
      // 12 rear-only `Port: any` power links on `left`
      dGutter.cables.push({
        id: `r-${i}`,
        mediaId: 'power-c13-c14',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'pdu', portRef: '' }],
        to: [{ placementId: id, portRef: '' }],
      });
    }
    expect(cableGutter(lib, dGutter, 34)).toBeCloseTo(10 + 12 * LANE_MIN, 5);
  });
});
