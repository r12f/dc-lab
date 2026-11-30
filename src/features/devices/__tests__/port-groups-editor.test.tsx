import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeDeviceForCategory } from '../../../domain/device/categories';
import { withPassThrough } from '../../../domain/device/ports';
import { DEVICE_TEMPLATES } from '../../../domain/device/templates';
import type { DeviceDefinition } from '../../../domain/device/types';
import { validateDevice } from '../../../domain/device/validate';
import { Library } from '../../../domain/library/library';
import { emptyProject } from '../../../domain/project/types';
import { SHIPPED_CATALOG } from '../../../domain/__tests__/catalog-fixture';
import { resolvePlacedPort } from '../../../domain/design/optics';
import type { DesignEditor } from '../../designer/use-design-editor';
import { CablingView } from '../../designer/cabling-view';
import { RackDeviceDrawing } from '../drawing/rack-device-drawing';
import {
  PortGroupsEditor,
  parseCommaStrings,
  parseNonNegativeInts,
  parsePositiveInts,
} from '../port-groups-editor';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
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
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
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
  className = '';
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  readonly style = new FakeStyle();
  disabled = false;
  checked = false;
  selected = false;
  private _value = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument) {
    const normalized = tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.type = normalized === 'INPUT' ? 'text' : '';
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = String(v);
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.className = str;
    else if (name === 'disabled') this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'disabled') this.disabled = false;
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
  oninput: unknown = null;
  onchange: unknown = null;
  readonly defaultView: Record<string, unknown>;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

function setNativeInputValue(input: FakeElement, next: string): void {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
  input.dispatch('input', { bubbles: true });
}

function typeCharByChar(input: FakeElement, text: string): void {
  act(() => {
    setNativeInputValue(input, '');
  });
  for (const ch of text) {
    act(() => {
      setNativeInputValue(input, input.value + ch);
    });
  }
}

describe('PortGroupsEditor comma-separated fields', () => {
  let activeRoot: Root | null = null;
  const g = globalThis as Record<string, unknown>;

  afterEach(() => {
    if (activeRoot) {
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    delete g.document;
    delete g.window;
    delete g.HTMLElement;
    delete g.HTMLInputElement;
    delete g.HTMLIFrameElement;
    delete g.IS_REACT_ACT_ENVIRONMENT;
  });

  it('parses comma-separated strings, non-negative hole indices, and positive port numbers without turning empty segments into 0', () => {
    expect(parseCommaStrings('')).toEqual([]);
    expect(parseCommaStrings('DR8, ')).toEqual(['DR8']);
    expect(parseCommaStrings('DR8, 2xDR4 LPO')).toEqual(['DR8', '2xDR4 LPO']);
    expect(parseCommaStrings('2x400G, 4x200G, ')).toEqual(['2x400G', '4x200G']);

    expect(parseNonNegativeInts('')).toEqual([]);
    expect(parseNonNegativeInts('2, ')).toEqual([2]);
    expect(parseNonNegativeInts('0, 2, 3, ')).toEqual([0, 2, 3]);
    expect(parseNonNegativeInts('-1, 2.5, abc, 4')).toEqual([4]);

    expect(parsePositiveInts('')).toEqual([]);
    expect(parsePositiveInts('1, ')).toEqual([1]);
    expect(parsePositiveInts('0, 1, 2, 3, ')).toEqual([1, 2, 3]);
    expect(parsePositiveInts('-2, 10, 7')).toEqual([10, 7]);
  });

  it('preserves commas and spaces on every keystroke across Supported reaches, Breakout modes, Port numbers, and Empty cells', async () => {
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const cpoInit = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('new-switch-cpo');
    const swInit = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch');
    let latest: DeviceDefinition = cpoInit;
    let switchDevice: (next: DeviceDefinition) => void = () => {};

    function Harness() {
      const [dev, setDev] = useState<DeviceDefinition>(cpoInit);
      latest = dev;
      switchDevice = setDev;
      return (
        <PortGroupsEditor
          device={dev}
          onChange={(next) => {
            latest = next;
            setDev(next);
          }}
        />
      );
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const inputByLabel = (prefix: string): FakeElement => {
      const lbl = container.queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.queryAll((s) => s.className === 'field-label')[0]?.textContent.startsWith(prefix) ?? false),
      )[0];
      expect(lbl).toBeDefined();
      return lbl.queryAll((el) => el.tagName === 'INPUT')[0]!;
    };

    // 1. Supported reaches on CPO switch: typing 'DR8, 2xDR4 LPO' preserves comma and internal space!
    const reachesInput = inputByLabel('Supported reaches');
    typeCharByChar(reachesInput, 'DR8, 2xDR4 LPO');
    expect(reachesInput.value).toBe('DR8, 2xDR4 LPO');
    expect(latest.ports[0].reaches).toEqual(['DR8', '2xDR4 LPO']);

    // 2. Port numbers in fill order: typing '1, 2, 3' preserves commas and spaces instead of concatenating '123'!
    const portNumsInput = inputByLabel('Port numbers in fill order');
    typeCharByChar(portNumsInput, '1, 2, 3');
    expect(portNumsInput.value).toBe('1, 2, 3');
    expect(latest.ports[0].portNumbers).toEqual([1, 2, 3]);

    // 3. Empty cells: typing '2, ' preserves trailing comma/space AND does NOT inject cell 0!
    const holesInput = inputByLabel('Empty cells');
    typeCharByChar(holesInput, '2, ');
    expect(holesInput.value).toBe('2, ');
    expect(latest.ports[0].holes).toEqual([2]);

    // Blurring tidies trailing punctuation back to canonical '2'; explicit '0, 2' keeps 0; clearing leaves undefined:
    act(() => {
      holesInput.dispatch('blur', { bubbles: false });
      holesInput.dispatch('focusout', { bubbles: true });
    });
    expect(holesInput.value).toBe('2');

    typeCharByChar(holesInput, '0, 2');
    expect(holesInput.value).toBe('0, 2');
    expect(latest.ports[0].holes).toEqual([0, 2]);

    act(() => {
      setNativeInputValue(holesInput, '');
    });
    expect(holesInput.value).toBe('');
    expect(latest.ports[0].holes).toBeUndefined();

    // 4. Switch to pluggable Switch template and type '2x400G, 4x200G' into Breakout modes:
    act(() => {
      switchDevice(swInit);
    });
    const breakoutInput = inputByLabel('Breakout modes');
    typeCharByChar(breakoutInput, '2x400G, 4x200G');
    expect(breakoutInput.value).toBe('2x400G, 4x200G');
    expect(latest.ports[0].breakoutModes).toEqual(['2x400G', '4x200G']);
  });

  it('supports passive fiber Optical engine = None, clears hidden breakoutModes, allows clearing Other face group id, and prevents duplicate React keys', async () => {
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const patchPanelInit = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('new-patch-panel');
    let latest: DeviceDefinition = patchPanelInit;
    let switchDevice: (next: DeviceDefinition) => void = () => {};

    function Harness() {
      const [dev, setDev] = useState<DeviceDefinition>(patchPanelInit);
      latest = dev;
      switchDevice = setDev;
      return (
        <PortGroupsEditor
          device={dev}
          onChange={(next) => {
            latest = normalizeDeviceForCategory(next);
            setDev(latest);
          }}
        />
      );
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const selectByLabelIn = (scope: FakeElement, prefix: string): FakeElement => {
      const lbl = scope.queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.queryAll((s) => s.className === 'field-label')[0]?.textContent.startsWith(prefix) ?? false),
      )[0];
      expect(lbl).toBeDefined();
      return lbl.queryAll((el) => el.tagName === 'SELECT')[0]!;
    };

    const inputByLabelIn = (scope: FakeElement, prefix: string): FakeElement => {
      const lbl = scope.queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.queryAll((s) => s.className === 'field-label')[0]?.textContent.startsWith(prefix) ?? false),
      )[0];
      expect(lbl).toBeDefined();
      return lbl.queryAll((el) => el.tagName === 'INPUT')[0]!;
    };

    const changeSelect = (sel: FakeElement, val: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, val);
        sel.dispatch('change', { bubbles: true });
      });
    };

    // 1. Passive patch-panel template renders Optical engine = None (value '') instead of CPO:
    const detailsCards = () => container.queryAll((el) => el.tagName === 'DETAILS');
    expect(selectByLabelIn(detailsCards()[0], 'Optical engine').value).toBe('');
    expect(latest.ports[0].opticalEngine).toBeUndefined();

    // 2. Start from blank switch with + Group twice -> PORTS and PORTS-2:
    const blankSwitch: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('custom-sw'),
      ports: [],
    };
    act(() => {
      switchDevice(blankSwitch);
    });
    const addBtn = () => container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Group')[0]!;
    act(() => {
      addBtn().dispatch('click', { bubbles: true });
    });
    act(() => {
      addBtn().dispatch('click', { bubbles: true });
    });
    expect(latest.ports.map((p) => p.id)).toEqual(['ports', 'ports-2']);
    expect(latest.ports[0].breakoutModes).toEqual(['4x25G']);

    // Setting Form factor = LC on PORTS keeps Optical engine = None (NOT forced CPO) and clears hidden breakoutModes:
    changeSelect(selectByLabelIn(detailsCards()[0], 'Form factor'), 'LC');
    expect(latest.ports[0].opticalEngine).toBeUndefined();
    expect(latest.ports[0].breakoutModes).toEqual([]);
    const summary0 = detailsCards()[0].queryAll((el) => el.tagName === 'SUMMARY')[0]!.textContent;
    expect(summary0).toContain('32x LC 100G');
    expect(summary0).not.toContain('CPO');

    // Explicitly choosing CPO enables Supported reaches; switching back to None clears opticalEngine, reaches, and breakoutModes:
    changeSelect(selectByLabelIn(detailsCards()[0], 'Optical engine'), 'cpo');
    expect(latest.ports[0].opticalEngine).toBe('cpo');
    typeCharByChar(inputByLabelIn(detailsCards()[0], 'Supported reaches'), 'DR4');
    expect(latest.ports[0].reaches).toEqual(['DR4']);
    changeSelect(selectByLabelIn(detailsCards()[0], 'Optical engine'), '');
    expect(latest.ports[0].opticalEngine).toBeUndefined();
    expect(latest.ports[0].reaches).toBeUndefined();

    // 3. On PORTS-2 (starts with QSFP28 + breakoutModes ['4x25G']), switching Role = Management, Form factor = RJ45, Speed G = 1
    //    clears hidden breakoutModes so validateDevice has zero '4x25G exceeds 1G' error:
    expect(latest.ports[1].breakoutModes).toEqual(['4x25G']);
    changeSelect(selectByLabelIn(detailsCards()[1], 'Role'), 'mgmt');
    changeSelect(selectByLabelIn(detailsCards()[1], 'Form factor'), 'RJ45');
    act(() => {
      setNativeInputValue(inputByLabelIn(detailsCards()[1], 'Speed G'), '1');
    });
    expect(latest.ports[1].breakoutModes).toEqual([]);
    changeSelect(selectByLabelIn(detailsCards()[0], 'Takes cable'), 'female');
    expect(validateDevice(latest)).toEqual([]);

    // 4. Enable Pass-through on PORTS and PORTS-2, backspace Other face group id to empty '', and type 'rear':
    const togglePassThrough = (card: FakeElement) => {
      const cb = card.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
      act(() => {
        cb.checked = true;
        cb.dispatch('click', { bubbles: true });
        cb.dispatch('change', { bubbles: true });
      });
    };
    togglePassThrough(detailsCards()[0]);
    togglePassThrough(detailsCards()[1]);

    const rearInput0 = inputByLabelIn(detailsCards()[0], 'Other face group id');
    expect(rearInput0.value).toBe('ports-r');
    typeCharByChar(rearInput0, 'rear');
    expect(rearInput0.value).toBe('rear');
    expect(latest.ports[0].passThrough?.rearId).toBe('rear');

    // Colliding 'rear' on PORTS-2 as well: clearing to '' works, typing 'rear' produces 'rear',
    // validateDevice reports the collision, and rendering Devices + Rack Designer logs ZERO duplicate-key errors!
    const rearInput1 = inputByLabelIn(detailsCards()[1], 'Other face group id');
    typeCharByChar(rearInput1, 'rear');
    expect(rearInput1.value).toBe('rear');
    expect(latest.ports[1].passThrough?.rearId).toBe('rear');
    expect(validateDevice(latest)).toContain('PORTS-2: other-face id "rear" is already used');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const placement = {
        id: 'p1',
        label: 'PP1',
        deviceId: latest.id,
        mount: { kind: 'rack' as const, position: 1, face: 'front' as const },
        portSettings: {},
        groupSettings: {},
      };
      const project = {
        ...emptyProject(),
        devices: [latest],
        rackDesigns: [
          {
            id: 'rack-1',
            name: 'Rack 1',
            abbr: 'R1',
            templateId: SHIPPED_CATALOG.racks[0].id,
            placements: [placement],
            cables: [],
          },
        ],
      };
      const lib = new Library(SHIPPED_CATALOG, project);
      const expanded = withPassThrough(latest);
      const ctx = {
        lib,
        selectedPorts: new Set<string>(),
        resolve: (ref: string) => resolvePlacedPort(lib, expanded, placement, ref),
      };
      act(() => {
        activeRoot!.render(
          <div>
            <svg>
              <RackDeviceDrawing device={expanded} ctx={ctx} />
            </svg>
            <CablingView
              lib={lib}
              design={project.rackDesigns[0]}
              editor={{ update: () => {} } as unknown as DesignEditor}
              onSelectCable={() => {}}
            />
          </div>,
        );
      });
      const dupKeyErrors = errSpy.mock.calls.filter((args) =>
        args.some((a) => String(a).includes('same key')),
      );
      expect(dupKeyErrors).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });
});
