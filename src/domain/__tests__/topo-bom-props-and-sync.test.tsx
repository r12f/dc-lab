import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { parseVirtual } from '../topo/virtual';
import { addLink, deleteGroup, deleteLink, newLinkName, setLinkField } from '../topo/edit';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import {
  cableBomToCsv,
  deviceBomToCsv,
  estimateTopoBom,
  linkPickKey,
  parseTopoLinkNames,
  reconcileTopoBomItems,
  topoBomColumns,
  unifiedTopoBomToCsv,
  type TopoBomSettings,
} from '../topo/bom';
import { BomTable } from '../../ui/bom-table';
import { useAppStore } from '../../state/store';
import { deviceBomStem, TopoBomActions, TopoBomPane } from '../../features/topo/topo-bom';

class FakeIFrameElement {}

type Listener = (ev: FakeClickEvent) => void;

interface FakeClickEvent {
  type: 'click';
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  button: number;
  detail: number;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, Listener[]>();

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

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = value ? [new FakeText(String(value), this.ownerDocument)] : [];
    for (const child of this.childNodes) child.parentNode = this;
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
    if (idx === -1) this.childNodes.push(child);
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
    const key = `${type}:${capture ? '1' : '0'}`;
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? '1' : '0'}`;
    const list = this.listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeClickEvent): void {
    const list = this.listeners.get(`${type}:${capture ? '1' : '0'}`);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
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
  className = '';
  style: Record<string, string> = {};
  disabled = false;
  selected = false;
  defaultSelected = false;
  value = '';
  private attrs = new Map<string, string>();

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'class') this.className = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
  }

  click(): void {
    if (this.disabled) return;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeClickEvent = {
      type: 'click',
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      button: 0,
      detail: 1,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners('click', true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners('click', false, ev);
    }
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (n: FakeNode) => {
      if (n instanceof FakeElement) {
        if (pred(n)) out.push(n);
      }
      for (const c of n.childNodes) visit(c);
    };
    visit(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown> = {
    HTMLIFrameElement: FakeIFrameElement,
    Event: class {},
  };

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let activeRoot: Root | null = null;
const prevGlobals = new Map<string, unknown>();

function installDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder Device BOM & Link BOM custom properties, CSV columns, and link pick lifecycle', () => {
  const vendorAec: ItemVariant = {
    id: 'vendora-aec-2m',
    name: 'VendorA 2m 800G AEC',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'VendorA',
    model: 'CAB-AEC-800G-2M',
    properties: { sku: 'SKU-AEC-2M', cable_lead_days: 14 },
    specs: { typicalW: 12 },
  };

  const vendorSwitch: ItemVariant = {
    id: 'vendorb-sw-64p',
    name: 'VendorB 64x800G Switch',
    target: 'device',
    itemId: 'switch-64x800g-osfp',
    vendor: 'VendorB',
    model: 'SW-64X800G',
    properties: { sku: 'SKU-SW-64P', dev_only_tag: 'RACK-MOUNT' },
  };

  const skuDef: PropertyDef = {
    id: 'sku',
    name: 'SKU',
    type: 'text',
    appliesTo: ['device', 'optic', 'cable'],
    showInBom: true,
  };

  const cableLeadDef: PropertyDef = {
    id: 'cable_lead_days',
    name: 'Lead time',
    type: 'number',
    unit: 'd',
    appliesTo: ['cable'],
    showInBom: true,
    defaultValue: 7,
  };

  const deviceOnlyDef: PropertyDef = {
    id: 'dev_only_tag',
    name: 'Mounting',
    type: 'text',
    appliesTo: ['device'],
    showInBom: true,
  };

  const hiddenCableDef: PropertyDef = {
    id: 'internal_note',
    name: 'Internal note',
    type: 'text',
    appliesTo: ['cable'],
    showInBom: false,
  };

  const allDefs: PropertyDef[] = [skuDef, cableLeadDef, deviceOnlyDef, hiddenCableDef];

  const project: Project = {
    ...emptyProject(),
    variants: [vendorAec, vendorSwitch],
    propertyDefs: allDefs,
  };
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, project);

  it('includes Show in BOM custom properties in Link BOM table and unified Export BOM CSV while omitting partial per-table BOM export buttons', () => {
    const src = setLinkField(SAMPLE_TOPOLOGY, 0, ['cable'], 'aec-800g');
    const v = parseVirtual(src);
    const settings: TopoBomSettings = {
      items: {
        'switch-64x800g-osfp': 'vendorb-sw-64p',
        [linkPickKey('server-t0')]: 'vendora-aec-2m',
      },
    };
    const bom = estimateTopoBom(lib, v, settings);

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    try {
      Object.assign(initial, { project });
      useAppStore.setState({ project });

      const html = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={v}
          source={src}
          settings={settings}
          filename="example-backend"
          height={320}
          onChange={() => {}}
        />,
      );

      // Header exposes unified Export BOM CSV and Export Connections CSV; partial Export CSV / Export Link BOM CSV are omitted.
      expect(html).toContain('>Export BOM CSV<');
      expect(html).toContain('>Export Connections CSV<');
      expect(html).not.toContain('>Export CSV<');
      expect(html).not.toContain('>Export Link BOM CSV<');

      const linkIdx = html.indexOf('<h3>Link BOM</h3>');
      expect(linkIdx).toBeGreaterThan(-1);
      const linkSlice = html.slice(linkIdx);

      // Link BOM shows SKU and Lead time (appliesTo includes 'cable' & showInBom=true),
      // and omits Mounting (device-only) and Internal note (showInBom=false).
      expect(linkSlice).toContain('<th>SKU</th>');
      expect(linkSlice).toContain('<th>Lead time</th>');
      expect(linkSlice).not.toContain('<th>Mounting</th>');
      expect(linkSlice).not.toContain('<th>Internal note</th>');
      expect(linkSlice).toContain('<td>SKU-AEC-2M</td>');
      expect(linkSlice).toContain('<td>14 d</td>');

      // Links with `no cable` (`t0-t1`, `t1-t2`) must not show cable property defaultValue (`7 d`).
      expect(linkSlice).not.toContain('<td>7 d</td>');

      // Clicking unified `Export BOM CSV` downloads `<filename>-bom.csv` covering Device BOM + Link BOM + custom properties!
      let exportedFilename = '';
      let exportedCsv = '';
      const actionsTree = TopoBomActions({
        lib,
        topo: v,
        bom,
        defs: allDefs,
        filename: 'example-backend',
        download: (fn, text) => {
          exportedFilename = fn;
          exportedCsv = text;
        },
      });
      const findExportBtn = (node: unknown, label: string): { onClick?: () => void } | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
          for (const child of node) {
            const found = findExportBtn(child, label);
            if (found) return found;
          }
          return undefined;
        }
        const el = node as { type?: unknown; props?: Record<string, unknown> };
        if (typeof el.type === 'function') {
          return findExportBtn((el.type as (p: Record<string, unknown>) => unknown)(el.props ?? {}), label);
        }
        if (el.type === 'button' && el.props?.children === label) {
          return el.props as { onClick?: () => void };
        }
        return findExportBtn(el.props?.children, label);
      };
      findExportBtn(actionsTree, 'Export BOM CSV')!.onClick!();

      expect(exportedFilename).toBe('example-backend-bom.csv');
      const lines = exportedCsv.split('\n');
      expect(lines[0]).toBe(
        'Item,Category,Vendor / Model (PN),SKU,Lead time,Mounting,Qty,Derivation,Power/pcs,Total W',
      );
      // Configured cable row (`server-t0`) carries SKU + Lead time (`14 d`) and blank device-only Mounting:
      expect(exportedCsv).toContain(
        '800G OSFP AEC,Cable,VendorA CAB-AEC-800G-2M,SKU-AEC-2M,14 d,,512,server-t0 512,24,12288',
      );
      // Unconfigured links (`t0-t1`, `t1-t2`) appear as `<link> (no cable)` placeholders with blank custom properties (not `7 d`):
      expect(exportedCsv).toContain('t0-t1 (no cable),Cable,,,,,128,t0-t1 128,0,0');
      expect(exportedCsv).toContain('t1-t2 (no cable),Cable,,,,,32,t1-t2 32,0,0');
      expect(unifiedTopoBomToCsv(lib, bom, allDefs)).toBe(exportedCsv);

      // Direct cableBomToCsv(lib, rows, defs) helper also remains functional
      expect(cableBomToCsv(lib, bom.cableBom, allDefs)).toContain('SKU-AEC-2M,14 d,512,server-t0 512,24,12288');
    } finally {
      Object.assign(initial, { project: prevProject });
      useAppStore.setState({ project: prevProject });
    }
  });

  it('exports Device BOM CSV via BomTable Export CSV button with Device BOM columns and no SI may adjust, while keeping Rack BOM Export CSV unchanged', () => {
    const src = `schema: dc-lab/topology@1
name: dev-csv-test
device_set_groups:
  leaf:
    role: tor
    count: 1024
    device_type: switch-64x800g-osfp
    ports:
      down: osfp{1-32}
`;
    const v = parseVirtual(src);
    const settings: TopoBomSettings = {
      items: {
        'switch-64x800g-osfp': 'vendorb-sw-64p',
      },
    };
    const bom = estimateTopoBom(lib, v, settings);
    const cols = topoBomColumns(allDefs);

    const csv = deviceBomToCsv(bom.lines, allDefs);
    const [header, row1] = csv.split('\n');
    expect(header).toBe('Item,Category,Vendor / Model (PN),SKU,Lead time,Mounting,Qty,Derivation,Power/pcs,Total W');
    expect(header).not.toContain('SI may adjust');
    expect(header).not.toContain('Unit W');
    expect(header).not.toContain('Notes');
    expect(row1).toBe(
      '64x800G OSFP Switch (2PSU),Switch,VendorB SW-64X800G,SKU-SW-64P,,RACK-MOUNT,1024,"leaf 1,024",1600,1638400',
    );

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    try {
      useAppStore.setState({ project });
      const { container } = installDom();
      const downloads: { filename: string; text: string; mime?: string }[] = [];

      activeRoot = createRoot(container as unknown as Element);
      act(() => {
        activeRoot!.render(
          <div>
            <div className="device-bom-wrap">
              <BomTable
                lines={bom.lines}
                filename={deviceBomStem('dev-csv-test')}
                columns={cols}
                itemsOf={(id) => lib.variants.of(id)}
                onPick={() => {}}
                download={(fn, text, mime) => downloads.push({ filename: fn, text, mime })}
              />
            </div>
            <div className="rack-bom-wrap">
              <BomTable
                lines={bom.lines}
                filename="rack-design-1"
                download={(fn, text, mime) => downloads.push({ filename: fn, text, mime })}
              />
            </div>
          </div>,
        );
      });

      const buttons = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Export CSV');
      expect(buttons).toHaveLength(2);

      // 1. Clicking Export CSV inside Device BOM (`columns={topoBomColumns(defs)}`)
      act(() => {
        buttons[0].click();
      });
      expect(downloads[0].filename).toBe('dev-csv-test-device-bom.csv');
      expect(downloads[0].mime).toBe('text/csv');
      expect(downloads[0].text).toBe(csv);

      // 2. Clicking Export CSV inside default Rack BOM (`columns` omitted) preserves Rack BOM columns
      act(() => {
        buttons[1].click();
      });
      expect(downloads[1].filename).toBe('rack-design-1-bom.csv');
      expect(downloads[1].text.split('\n')[0]).toBe(
        'Item,Category,Vendor / Model (PN),SKU,Lead time,Mounting,Qty,SI may adjust,Unit W,Total W,Notes',
      );
    } finally {
      if (activeRoot) {
        act(() => {
          activeRoot?.unmount();
        });
        activeRoot = null;
      }
      useAppStore.setState({ project: prevProject });
    }
  });

  it('preserves per-link SKU picks across YAML link renames (including multi-step/syntax-error edits and reorderings) and prunes deleted link picks on link or group deletion', () => {
    const src0 = setLinkField(SAMPLE_TOPOLOGY, 0, ['cable'], 'aec-800g');
    expect(parseTopoLinkNames(src0)).toEqual(['server-t0', 't0-t1', 't1-t2']);

    let items: Record<string, string> | undefined = {
      'switch-64x800g-osfp': 'vendorb-sw-64p',
      [linkPickKey('server-t0')]: 'vendora-aec-2m',
    };

    // 1. Direct YAML edit renaming `name: server-t0` -> `name: srv-tor` carries `link:server-t0` to `link:srv-tor`
    const srcRenamed = src0.replace('name: server-t0', 'name: srv-tor');
    items = reconcileTopoBomItems(src0, srcRenamed, items);
    expect(items).toEqual({
      'switch-64x800g-osfp': 'vendorb-sw-64p',
      [linkPickKey('srv-tor')]: 'vendora-aec-2m',
    });
    const bomRenamed = estimateTopoBom(lib, parseVirtual(srcRenamed), { items });
    expect(bomRenamed.cableBom[0]).toMatchObject({
      link: 'srv-tor',
      itemId: 'vendora-aec-2m',
      vendorModel: 'VendorA CAB-AEC-800G-2M',
      unitW: 24,
      totalW: 12288,
    });

    // 2. Intermediate broken YAML (`name: "spine-tor` unclosed quote) does NOT drop picks
    const srcBroken = srcRenamed.replace('name: srv-tor', 'name: "spine-tor');
    expect(parseTopoLinkNames(srcBroken)).toBeUndefined();
    const itemsDuringBroken = reconcileTopoBomItems(srcRenamed, srcBroken, items);
    expect(itemsDuringBroken).toEqual(items);
    const srcFixed = srcBroken.replace('name: "spine-tor', 'name: "spine-tor"');
    items = reconcileTopoBomItems(srcRenamed, srcFixed, itemsDuringBroken);
    expect(items).toEqual({
      'switch-64x800g-osfp': 'vendorb-sw-64p',
      [linkPickKey('spine-tor')]: 'vendora-aec-2m',
    });

    // 3. Reordering existing links in YAML keeps each link's own SKU pick
    const srcTwoLinks = `schema: dc-lab/topology@1
name: two
device_set_groups:
  a: { role: server, count: 2, ports: { p: p{1-2} } }
  b: { role: tor, count: 2, ports: { p: p{1-2} } }
topo:
  - name: first
    from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
    cable: aec-800g
  - name: second
    from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
    cable: aec-800g
`;
    const srcSwappedOrder = `schema: dc-lab/topology@1
name: two
device_set_groups:
  a: { role: server, count: 2, ports: { p: p{1-2} } }
  b: { role: tor, count: 2, ports: { p: p{1-2} } }
topo:
  - name: second
    from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
    cable: aec-800g
  - name: first
    from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
    cable: aec-800g
`;
    expect(
      reconcileTopoBomItems(srcTwoLinks, srcSwappedOrder, {
        [linkPickKey('first')]: 'vendora-aec-2m',
      }),
    ).toEqual({
      [linkPickKey('first')]: 'vendora-aec-2m',
    });

    // 4. Adding `+ New -> Link` (`link`), picking a PN, deleting `link`, then adding `+ New -> Link` (`link`) again starts at Generic
    const added1 = addLink(srcFixed, {
      name: newLinkName(srcFixed),
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      cable: 'aec-800g',
    });
    expect(parseVirtual(added1.source).links[added1.index].name).toBe('link');
    items = { ...items, [linkPickKey('link')]: 'vendora-aec-2m' };

    const afterDeleteLink = deleteLink(added1.source, added1.index);
    items = reconcileTopoBomItems(added1.source, afterDeleteLink, items);
    expect(items).toEqual({
      'switch-64x800g-osfp': 'vendorb-sw-64p',
      [linkPickKey('spine-tor')]: 'vendora-aec-2m',
    });

    const added2 = addLink(afterDeleteLink, {
      name: newLinkName(afterDeleteLink),
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      cable: 'aec-800g',
    });
    items = reconcileTopoBomItems(afterDeleteLink, added2.source, items);
    const bomReadded = estimateTopoBom(lib, parseVirtual(added2.source), { items });
    const readdedRow = bomReadded.cableBom.find((r) => r.link === 'link')!;
    expect(readdedRow.itemId).toBe('aec-800g--generic');
    expect(readdedRow.unitW).toBe(0);

    // 5. Deleting a group (`server`) removes its links (`spine-tor`, `link`) and prunes their `link:*` picks while keeping device picks
    const afterDeleteGroup = deleteGroup(added2.source, 'server');
    items = reconcileTopoBomItems(added2.source, afterDeleteGroup, items);
    expect(items).toEqual({
      'switch-64x800g-osfp': 'vendorb-sw-64p',
    });

    // 6. Store-level `TopoModule` simulation: when all `link:*` picks are pruned and no device picks exist, `bom` is omitted cleanly
    const onlyLinkItems = reconcileTopoBomItems(added1.source, afterDeleteLink, {
      [linkPickKey('link')]: 'vendora-aec-2m',
    });
    expect(onlyLinkItems).toBeUndefined();
  });
});
