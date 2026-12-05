import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../../app/top-bar';
import { DeviceInspector } from '../../features/devices/device-inspector';
import { ItemVariantEditor } from '../../features/items/item-variant-editor';
import { useItemVariants } from '../../features/items/use-item-variants';
import { CableInspector } from '../../features/optics/cable-inspector';
import { OpticInspector } from '../../features/optics/optic-inspector';
import { RackInspector } from '../../features/racks/rack-inspector';
import * as downloadMod from '../../io/download';
import { projectFiles } from '../../io/gateway';
import { useAppStore } from '../../state/store';
import { useLibrary } from '../../state/use-library';
import { buildRackBom } from '../bom/rack-bom';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { DESIGN_SCHEMA } from '../design/types';
import { DEVICE_TEMPLATES } from '../device/templates';
import { genericVariantId, ITEM_SCHEMA, type ItemVariant } from '../items/types';
import { newLayout } from '../layout/factory';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { parseOpenedFile } from '../project/serializer';
import { newPropertyDef } from '../properties/properties';
import { TOPOLOGY_SCHEMA } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeStyle {
  private props = new Map<string, string>();
  [key: string]: unknown;
  setProperty(name: string, value: string | null): void {
    if (value === null || value === '') {
      this.props.delete(name);
      delete this[name];
      return;
    }
    const str = String(value);
    this.props.set(name, str);
    this[name] = str;
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return prev;
  }
}

class FakeClassList {
  private set = new Set<string>();
  syncFrom(className: string): void {
    this.set = new Set(className.split(/\s+/).filter(Boolean));
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
    for (const c of this.childNodes) c.parentNode = this;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      key: init.key ?? '',
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(value: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = value;
  }
  override get textContent(): string {
    return this.nodeValue;
  }
  override set textContent(v: string) {
    this.nodeValue = String(v);
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
  checked = false;
  selected = false;
  value = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get className(): string {
    return this._className;
  }

  set className(v: string) {
    this._className = String(v);
    this.classList.syncFrom(this._className);
    this.attrs.set('class', this._className);
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList.syncFrom(str);
    } else if (name === 'disabled') {
      this.disabled = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    }
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  readonly defaultView: Record<string, unknown>;
  private winListeners = new Map<string, Listener[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    const winListeners = this.winListeners;
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, true);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let activeRoot: Root | null = null;
const savedGlobals = new Map<string, unknown>();
const origOpenFile = projectFiles.openFile;

function installFakeDom(): { container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'localStorage', 'confirm', 'alert', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.confirm = () => true;
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container };
}

function GenericItemHarness({ itemId, itemTypeName }: { itemId: string; itemTypeName: string }) {
  const lib = useLibrary();
  const commands = useItemVariants(lib);
  const variant = lib.variants.defaultOf(itemId);
  if (!variant) return null;
  const builtin = lib.devices.sourceOf(itemId) === 'builtin';
  return (
    <ItemVariantEditor
      lib={lib}
      variant={variant}
      itemTypeName={itemTypeName}
      readOnly={commands.isReadOnly(variant, builtin)}
      commands={commands}
    />
  );
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  projectFiles.openFile = origOpenFile;
  vi.restoreAllMocks();
  useAppStore.setState({
    project: emptyProject(),
    tab: 'devices',
    selected: { devices: undefined, racks: undefined, optics: undefined, designer: undefined, layout: undefined, topo: undefined },
  });
  useAppStore.getState().bindFile(undefined, undefined);

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('Standalone exported JSON round-trip: custom property definitions, Generic item integrity, and Open navigation', () => {
  it('preserves custom property definitions across Export device/rack/optic/cable JSON -> Open, keeps Generic vendor & non-deletable, and navigates to the opened item', async () => {
    const { container } = installFakeDom();
    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    // 1. Create custom switch "Acme Edge Switch" with custom property Zone = "Hall-A" on its Generic item.
    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Edge Switch',
    };
    const customRack = { ...structuredClone(SHIPPED_CATALOG.racks[0]!), id: 'new-rack', name: 'Acme Open Rack' };
    const customOptic = { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'new-optic', name: 'Acme 800G Optic' };
    const customCable = { ...structuredClone(SHIPPED_CATALOG.cableMedia[0]!), id: 'new-cable', name: 'Acme DAC Cable' };

    useAppStore.getState().upsert('devices', sw);
    useAppStore.getState().upsert('racks', customRack);
    useAppStore.getState().upsert('optics', customOptic);
    useAppStore.getState().upsert('cableMedia', customCable);

    useAppStore.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Zone', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    });

    const saveGenericProp = (target: ItemVariant['target'], itemId: string, itemName: string, val: string) => {
      const gid = genericVariantId(itemId);
      useAppStore.getState().upsert('variants', {
        id: gid,
        name: `Generic ${itemName}`,
        target,
        itemId,
        vendor: 'Generic',
        model: itemName,
        properties: { 'property-1': val },
      });
    };
    saveGenericProp('device', 'new-switch', 'Acme Edge Switch', 'Hall-A');
    saveGenericProp('rack', 'new-rack', 'Acme Open Rack', 'Row-B');
    saveGenericProp('optic', 'new-optic', 'Acme 800G Optic', 'Cage-1');
    saveGenericProp('cable', 'new-cable', 'Acme DAC Cable', 'Tray-2');

    const projBeforeExport = useAppStore.getState().project;
    const libBeforeExport = new Library(SHIPPED_CATALOG, projBeforeExport);

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <DeviceInspector
            lib={libBeforeExport}
            device={libBeforeExport.devices.get('new-switch')!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
            onProfileChange={() => {}}
            selectedPorts={new Set()}
            onSelectPorts={() => {}}
          />
          <RackInspector
            lib={libBeforeExport}
            variants={{
              save: () => {},
              add: () => '',
              duplicate: () => '',
              del: () => {},
              canDelete: () => false,
              isReadOnly: () => false,
            }}
            rack={libBeforeExport.racks.get('new-rack')!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
            onSelectElement={() => {}}
          />
          <OpticInspector
            optic={libBeforeExport.optics.get('new-optic')!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />
          <CableInspector
            cable={libBeforeExport.cableMedia.get('new-cable')!}
            readOnly={false}
            onChange={() => {}}
            onDuplicate={() => {}}
          />
        </>,
      );
    });

    for (const label of ['Export device JSON', 'Export rack JSON', 'Export optic JSON', 'Export cable JSON']) {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Missing button ${label}`).toBeDefined();
      act(() => {
        btn.dispatch('click');
      });
    }
    expect(downloads.map((d) => d.filename)).toEqual(['new-switch.json', 'new-rack.json', 'new-optic.json', 'new-cable.json']);

    // 2. Select built-in 32x800G OSFP Switch in Devices, switch to Rack Designer, and Open new-switch.json!
    act(() => {
      useAppStore.getState().select('devices', 'switch-32x800g-osfp');
      useAppStore.getState().setTab('designer');
    });

    projectFiles.openFile = async () => ({
      ref: { name: 'new-switch.json' } as never,
      text: downloads[0]!.text,
    });

    const clickOpenFile = async () => {
      act(() => {
        const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
        const caret = topbar.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
        caret.dispatch('click');
      });
      await act(async () => {
        const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
        const item = topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
        item.dispatch('click');
      });
    };

    await clickOpenFile();

    // Must navigate directly to `devices` and select `new-switch` (clearing stale `switch-32x800g-osfp`).
    expect(useAppStore.getState().tab).toBe('devices');
    expect(useAppStore.getState().selected.devices).toBe('new-switch');
    expect(useAppStore.getState().project.propertyDefs).toEqual([
      expect.objectContaining({ id: 'property-1', name: 'Zone', type: 'text', showInBom: true }),
    ]);

    const libAfterOpen = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    const genericAfterOpen = libAfterOpen.variants.defaultOf('new-switch')!;
    expect(genericAfterOpen.vendor).toBe('Generic');
    expect(genericAfterOpen.model).toBe('Acme Edge Switch');
    expect(genericAfterOpen.properties).toEqual({ 'property-1': 'Hall-A' });

    // Render Generic item editor: Zone = Hall-A is visible, Vendor = Generic, and NO "✕ Delete item" button!
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <GenericItemHarness itemId="new-switch" itemTypeName="Acme Edge Switch" />
        </>,
      );
    });
    expect(container.textContent).not.toContain('No custom properties.');
    expect(container.textContent).toContain('Zone');
    const deleteBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Delete item'));
    expect(deleteBtns).toHaveLength(0);

    // Also verify rack, optic, and cable exports round-trip their `Zone` property and navigate on Open:
    const expectedOpens: { idx: number; tab: string; selKey: string; id: string; expectedVal: string }[] = [
      { idx: 1, tab: 'racks', selKey: 'new-rack', id: 'new-rack', expectedVal: 'Row-B' },
      { idx: 2, tab: 'optics', selKey: 'optic:new-optic', id: 'new-optic', expectedVal: 'Cage-1' },
      { idx: 3, tab: 'optics', selKey: 'cable:new-cable', id: 'new-cable', expectedVal: 'Tray-2' },
    ];
    for (const c of expectedOpens) {
      projectFiles.openFile = async () => ({
        ref: { name: downloads[c.idx]!.filename } as never,
        text: downloads[c.idx]!.text,
      });
      await clickOpenFile();
      expect(useAppStore.getState().tab).toBe(c.tab);
      expect(useAppStore.getState().selected[c.tab as 'racks' | 'optics']).toBe(c.selKey);
      expect(useAppStore.getState().project.propertyDefs.find((d) => d.id === 'property-1')?.name).toBe('Zone');
      const libLoaded = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const gen = libLoaded.variants.defaultOf(c.id)!;
      expect(gen.vendor).toBe('Generic');
      expect(gen.properties).toEqual({ 'property-1': c.expectedVal });
    }
  });

  it('reconstructs missing propertyDefs and Generic vendor/model when opening legacy standalone JSON without propertyDefs', () => {
    const rawSw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      schema: 'dc-lab/device@1',
      name: 'Acme Edge Switch',
      properties: { 'property-1': 'Hall-A', 'lead-weeks': 6, approved: true },
    };
    const { project, kind } = parseOpenedFile(JSON.stringify(rawSw));
    expect(kind).toBe('item');
    expect(project.propertyDefs).toEqual([
      { id: 'property-1', name: 'Property 1', appliesTo: ['device'], type: 'text', showInBom: true },
      { id: 'lead-weeks', name: 'Lead weeks', appliesTo: ['device'], type: 'number', showInBom: true },
      { id: 'approved', name: 'Approved', appliesTo: ['device'], type: 'boolean', showInBom: true },
    ]);

    const lib = new Library(SHIPPED_CATALOG, project);
    const generic = lib.variants.defaultOf('new-switch')!;
    expect(generic.vendor).toBe('Generic');
    expect(generic.model).toBe('Acme Edge Switch');
    expect(generic.properties).toEqual({ 'property-1': 'Hall-A', 'lead-weeks': 6, approved: true });

    const design = newDesign('d1', 'Edge Rack', SHIPPED_CATALOG.racks[0]!.id);
    design.placements.push(newPlacement('p1', 'new-switch', 'SW1', { kind: 'rack', position: 1, face: 'front' }));
    const bomLine = buildRackBom(lib, design).find((l) => l.kind === 'device')!;
    expect(bomLine.vendorModel).toBe('Generic Acme Edge Switch');
    expect(bomLine.properties).toEqual({ 'property-1': 'Hall-A', 'lead-weeks': 6, approved: true });
  });

  it('navigates to designer/layout/topo/item on standalone Open (including dc-lab/design@1) and clears stale catalog selections on New', async () => {
    const { container } = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    const clickTopbarButton = (label: string) => {
      const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
      const btn = topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0]!;
      btn.dispatch('click');
    };

    const standaloneCases = [
      {
        name: 'design-v1.json',
        json: JSON.stringify({ ...newDesign('leaf-rack', 'Leaf Rack', SHIPPED_CATALOG.racks[0]!.id), schema: DESIGN_SCHEMA }),
        tab: 'designer',
        sel: 'leaf-rack',
      },
      {
        name: 'design-alias.json',
        json: JSON.stringify({ ...newDesign('spine-rack', 'Spine Rack', SHIPPED_CATALOG.racks[0]!.id), schema: 'dc-lab/design@1' }),
        tab: 'designer',
        sel: 'spine-rack',
      },
      {
        name: 'hall-layout.json',
        json: JSON.stringify(newLayout('hall-1', 'Hall 1')),
        tab: 'layout',
        sel: 'hall-1',
      },
      {
        name: 'fabric-topo.json',
        json: JSON.stringify({ schema: TOPOLOGY_SCHEMA, id: 'pod-topo', name: 'Pod Topo', source: 'device_set_groups: {}\ntopo: []\n' }),
        tab: 'topo',
        sel: 'pod-topo',
      },
      {
        name: 'vendor-item.json',
        json: JSON.stringify({
          schema: ITEM_SCHEMA,
          id: 'acme-sw-item',
          name: 'Acme SKU-1',
          target: 'device',
          itemId: 'switch-64x800g-osfp',
          vendor: 'Acme',
          model: 'SKU-1',
          properties: { 'property-1': 'Pod-A' },
        }),
        tab: 'devices',
        sel: 'item:acme-sw-item',
      },
    ] as const;

    for (const c of standaloneCases) {
      projectFiles.openFile = async () => ({
        ref: { name: c.name } as never,
        text: c.json,
      });
      act(() => {
        const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
        const caret = topbar.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
        caret.dispatch('click');
      });
      await act(async () => {
        const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
        const item = topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
        item.dispatch('click');
      });
      expect(useAppStore.getState().tab).toBe(c.tab);
      expect(useAppStore.getState().selected[c.tab]).toBe(c.sel);
    }

    // Select built-in items across devices, racks, and optics, then click Topbar New -> all catalog selections clear!
    act(() => {
      useAppStore.getState().select('devices', 'switch-32x800g-osfp');
      useAppStore.getState().select('racks', SHIPPED_CATALOG.racks[0]!.id);
      useAppStore.getState().select('optics', `optic:${SHIPPED_CATALOG.optics[0]!.id}`);
    });
    act(() => {
      clickTopbarButton('New');
    });
    expect(useAppStore.getState().selected.devices).toBeUndefined();
    expect(useAppStore.getState().selected.racks).toBeUndefined();
    expect(useAppStore.getState().selected.optics).toBeUndefined();
  });
});
