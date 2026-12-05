import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { hasPort, supportsProfileSettings, withPassThrough } from '../device/ports';
import { pruneDeviceProfileSettings } from '../device/port-settings';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceDefinition } from '../device/types';
import { validateDevice } from '../device/validate';
import { Library } from '../library/library';
import { serializeDevice } from '../project/serializer';
import { emptyProject } from '../project/types';
import { BreakoutProfilesEditor } from '../../features/devices/breakout-profiles-editor';
import { DeviceInspector } from '../../features/devices/device-inspector';
import { PortGroupsEditor } from '../../features/devices/port-groups-editor';
import { PowerInputForm } from '../../features/devices/power-input-form';
import { PortSettingFields } from '../../ui/port-setting-fields';

class FakeIFrameElement {}
class FakeText {
  readonly nodeType = 3;
  readonly nodeName = '#text';
  parentNode: FakeElement | null = null;
  nodeValue: string;
  constructor(v: string) {
    this.nodeValue = v;
  }
}
class FakeElement {
  readonly nodeType: number = 1;
  readonly nodeName: string;
  readonly tagName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  childNodes: (FakeElement | FakeText)[] = [];
  className = '';
  type = '';
  open = false;
  disabled = false;
  selected = false;
  checked = false;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  private _value = '';
  readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
  private attrs = new Map<string, string>();
  private listeners = new Map<string, { fn: (ev: Record<string, unknown>) => void; capture: boolean }[]>();
  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
    this.type = this.tagName === 'INPUT' ? 'text' : '';
  }
  get value() {
    if (this.tagName === 'SELECT') return this.options.find((o) => o.selected)?.value ?? this._value;
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
    if (this.tagName === 'SELECT') {
      for (const o of this.options) o.selected = o.value === this._value;
    }
  }
  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c instanceof FakeText ? c.nodeValue : c.textContent)).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(String(v)));
  }
  appendChild<T extends FakeElement | FakeText>(c: T): T {
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore<T extends FakeElement | FakeText>(c: T, ref: FakeElement | FakeText | null): T {
    c.parentNode = this;
    if (!ref) {
      this.childNodes.push(c);
      return c;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx >= 0) this.childNodes.splice(idx, 0, c);
    else this.childNodes.push(c);
    return c;
  }
  removeChild<T extends FakeElement | FakeText>(c: T): T {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'open') this.open = true;
    if (k === 'disabled') this.disabled = true;
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'open') this.open = false;
    if (k === 'disabled') this.disabled = false;
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
    const list = this.listeners.get(type);
    if (list) this.listeners.set(type, list.filter((l) => l.fn !== fn));
  }
  dispatch(type: string, bubbles = true) {
    const chain: FakeElement[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
      if (!bubbles) break;
    }
    let stopped = false;
    const ev: Record<string, unknown> = {
      type,
      bubbles,
      cancelable: true,
      defaultPrevented: false,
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
    for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
      ev.currentTarget = chain[i];
      for (const l of chain[i].listeners.get(type) ?? []) if (l.capture) l.fn(ev);
    }
    for (let i = 0; i < chain.length && !stopped; i++) {
      ev.currentTarget = chain[i];
      for (const l of chain[i].listeners.get(type) ?? []) if (!l.capture) l.fn(ev);
    }
  }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeElement | FakeText) => {
      if (n instanceof FakeElement) {
        if (pred(n)) out.push(n);
        for (const c of n.childNodes) walk(c);
      }
    };
    walk(this);
    return out;
  }
}
class FakeDocument extends FakeElement {
  override readonly nodeType = 9;
  override readonly nodeName = '#document';
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  readonly defaultView: Record<string, unknown>;
  constructor() {
    super('#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLDetailsElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  createElement(t: string) {
    return new FakeElement(t, this);
  }
  createElementNS(_ns: string, t: string) {
    return new FakeElement(t, this);
  }
  createTextNode(t: string) {
    return new FakeText(t);
  }
}

describe('Devices passive patch groups, port-override reconciliation, and Remove PDU input (#243)', () => {
  const lib = new Library(SHIPPED_CATALOG, emptyProject());

  it('omits 1x0G and Reach (fiber engine) on passive fiber patch groups and derived pass-through twins while preserving CPO/NPO and laser settings', () => {
    const patchTpl = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('patch-1');
    const expandedPatch = withPassThrough(patchTpl);
    expect(expandedPatch.ports.map((g) => g.id)).toEqual(['mpo', 'mpo-r']);
    expect(expandedPatch.ports.map((g) => supportsProfileSettings(g))).toEqual([false, false]);

    const patchHtml = renderToStaticMarkup(
      <BreakoutProfilesEditor
        lib={lib}
        device={expandedPatch}
        readOnly={false}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set(['mpo/1'])}
        onSelectPorts={() => {}}
      />,
    );
    expect(patchHtml).toContain('Passive fiber ports have no speed or reach settings.');
    expect(patchHtml).toContain('No configurable port groups.');
    expect(patchHtml).not.toContain('1x0G');
    expect(patchHtml).not.toContain('Speed / breakout');
    expect(patchHtml).not.toContain('Reach (fiber engine)');
    expect(patchHtml).not.toContain('>MPO (rear)<');

    // Rack Designer (!profile) still offers Cable (fits MPO-12) without 1x0G or Reach (fiber engine):
    const designerPassiveHtml = renderToStaticMarkup(
      <PortSettingFields lib={lib} group={expandedPatch.ports[0]} value={{}} onChange={() => {}} />,
    );
    expect(designerPassiveHtml).toContain('Connector Type: MPO-12');
    expect(designerPassiveHtml).toContain('Cable (fits MPO-12)');
    expect(designerPassiveHtml).not.toContain('1x0G');
    expect(designerPassiveHtml).not.toContain('Reach (fiber engine)');

    // Active CPO switch keeps Speed / breakout, Reach (CPO engine), and Laser module (ELSFP):
    const cpoTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-1');
    const cpoHtml = renderToStaticMarkup(
      <BreakoutProfilesEditor
        lib={lib}
        device={cpoTpl}
        readOnly={false}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set()}
        onSelectPorts={() => {}}
      />,
    );
    expect(cpoHtml).toContain('Speed / breakout');
    expect(cpoHtml).toContain('Reach (CPO engine)');
    expect(cpoHtml).toContain('Laser module (ELSFP)');
    expect(cpoHtml).not.toContain('Reach (fiber engine)');

    for (const d of SHIPPED_CATALOG.devices) {
      expect(validateDevice(d)).toEqual([]);
    }
  });

  it('prunes out-of-range, non-pluggable, passive, and removed group overrides and reconciles selectedPorts without stranding orphan overrides', async () => {
    const g = globalThis as Record<string, unknown>;
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;

    try {
      let sw: DeviceDefinition = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('sw-custom');
      sw = {
        ...sw,
        breakoutProfiles: [
          {
            id: 'default',
            name: 'Default',
            groupDefaults: { data: { mode: '2x400G', reach: '2xDR4' } },
            overrides: {
              'data/2': { reach: '' },
              'data/32': { reach: '', opticId: '' },
            },
          },
        ],
      };
      let selected = new Set<string>(['data/32']);
      const save = (next: DeviceDefinition) => {
        sw = pruneDeviceProfileSettings(next);
        selected = new Set([...selected].filter((r) => hasPort(sw, r)));
      };
      const renderInspector = () => {
        act(() => {
          root.render(
            <DeviceInspector
              lib={lib}
              device={sw}
              readOnly={false}
              onChange={save}
              onDuplicate={() => {}}
              profileId={undefined}
              onProfileChange={() => {}}
              selectedPorts={selected}
              onSelectPorts={(refs) => {
                selected = new Set(refs);
              }}
            />,
          );
        });
      };

      renderInspector();
      expect(container.textContent).toContain('Port data/32');
      expect(container.textContent).toContain('Port overrides (2)');

      // 1. Shrink OSFP Count from 32 to 4 in PortGroupsEditor: data/32 override and selection are pruned immediately
      const countInputs = container.findAll(
        (el) => el.tagName === 'LABEL' && el.textContent.startsWith('Count'),
      );
      const osfpCountInput = countInputs[0]!.findAll((el) => el.tagName === 'INPUT')[0]!;
      act(() => {
        valueSetter.call(osfpCountInput, '4');
        osfpCountInput.dispatch('input');
        osfpCountInput.dispatch('change');
      });
      renderInspector();

      expect(sw.ports[0].count).toBe(4);
      expect(sw.breakoutProfiles[0].overrides).toEqual({ 'data/2': { reach: '' } });
      expect(selected.has('data/32')).toBe(false);
      expect(container.textContent).not.toContain('Port data/32');
      expect(container.textContent).toContain('Port overrides (1)');
      expect(container.textContent).toContain('Click ports on the canvas to configure them.');

      // 2. Switching OSFP Form factor to passive MPO-12 prunes groupDefaults.data and overrides['data/2']
      let passiveAttempt: DeviceDefinition = sw;
      act(() => {
        root.render(
          <PortGroupsEditor
            device={sw}
            onChange={(next) => {
              passiveAttempt = next;
            }}
          />,
        );
      });
      const formFactorSelect = container
        .findAll((el) => el.tagName === 'LABEL' && el.textContent.startsWith('Form factor'))[0]!
        .findAll((el) => el.tagName === 'SELECT')[0]!;
      act(() => {
        valueSetter.call(formFactorSelect, 'MPO-12');
        formFactorSelect.dispatch('change');
      });
      expect(passiveAttempt.breakoutProfiles[0].groupDefaults).toEqual({});
      expect(passiveAttempt.breakoutProfiles[0].overrides).toEqual({});

      // 3. Re-render DeviceInspector and click Remove group on OSFP: overrides are cleared and no "Select ports from a single group." appears
      selected = new Set(['data/2']);
      renderInspector();
      const removeGroupBtn = container.findAll(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Remove group',
      )[0]!;
      act(() => {
        removeGroupBtn.dispatch('click');
      });
      renderInspector();

      expect(sw.ports.some((p) => p.id === 'data')).toBe(false);
      expect(sw.breakoutProfiles[0].groupDefaults).toEqual({});
      expect(sw.breakoutProfiles[0].overrides).toEqual({});
      expect(container.textContent).not.toContain('Port overrides');
      expect(container.textContent).not.toContain('Select ports from a single group.');
      expect(container.textContent).toContain('Click ports on the canvas to configure them.');

      // 4. Multi-group selection of 2 valid ports from different groups still prompts "Select ports from a single group."
      const freshSw = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('sw-multi');
      const multiGroupHtml = renderToStaticMarkup(
        <BreakoutProfilesEditor
          lib={lib}
          device={freshSw}
          readOnly={false}
          onChange={() => {}}
          onProfileChange={() => {}}
          selectedPorts={new Set(['data/1', 'service/1'])}
          onSelectPorts={() => {}}
        />,
      );
      expect(multiGroupHtml).toContain('Select ports from a single group.');

      // 5. Raw imported device with an orphan override ('ghost/99') offers both inline ✕ removal and Clear overrides
      let importedSw: DeviceDefinition = {
        ...freshSw,
        breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: { 'ghost/99': { opticId: '' } } }],
      };
      selected = new Set(['ghost/99']);
      act(() => {
        root.render(
          <BreakoutProfilesEditor
            lib={lib}
            device={importedSw}
            readOnly={false}
            onChange={(next) => {
              importedSw = next;
            }}
            onProfileChange={() => {}}
            selectedPorts={selected}
            onSelectPorts={(refs) => {
              selected = new Set(refs);
            }}
          />,
        );
      });
      expect(container.textContent).toContain('Port ghost/99 (missing port)');
      expect(container.textContent).not.toContain('Select ports from a single group.');
      const clearBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Clear overrides')[0]!;
      act(() => {
        clearBtn.dispatch('click');
      });
      expect(importedSw.breakoutProfiles[0].overrides).toEqual({});
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete g.document;
      delete g.window;
      delete g.HTMLElement;
      delete g.HTMLInputElement;
      delete g.HTMLSelectElement;
      delete g.HTMLDetailsElement;
      delete g.HTMLIFrameElement;
      delete g.IS_REACT_ACT_ENVIRONMENT;
    }
  });

  it('adds and removes PDU input feed cleanly in PowerInputForm when Category is PDU', async () => {
    const g = globalThis as Record<string, unknown>;
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      let pduDev: DeviceDefinition = {
        ...DEVICE_TEMPLATES.find((t) => t.id === 'blank')!.build('pdu-blank'),
        category: 'pdu',
        power: { typicalW: 10, maxW: 20, capacityW: 11000 },
      };
      const renderForm = () => {
        act(() => {
          root.render(
            <PowerInputForm
              device={pduDev}
              onChange={(next) => {
                pduDev = next;
              }}
            />,
          );
        });
      };

      renderForm();
      const addPduBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.textContent === '+ PDU input')[0]!;
      expect(addPduBtn).toBeDefined();

      act(() => {
        addPduBtn.dispatch('click');
      });
      renderForm();

      expect(pduDev.pdu).toEqual({ phases: 3, voltageV: 415, inputCurrentA: 32, inputPlug: 'IEC 60309 32A' });
      const removePduBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Remove PDU input')[0]!;
      expect(removePduBtn).toBeDefined();

      act(() => {
        removePduBtn.dispatch('click');
      });
      renderForm();

      expect(pduDev.pdu).toBeUndefined();
      expect('pdu' in pduDev).toBe(false);
      expect(JSON.parse(serializeDevice(pduDev))).not.toHaveProperty('pdu');
      expect(container.findAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
        '+ PSUs',
        '+ PDU input',
      ]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete g.document;
      delete g.window;
      delete g.HTMLElement;
      delete g.HTMLInputElement;
      delete g.HTMLSelectElement;
      delete g.HTMLDetailsElement;
      delete g.HTMLIFrameElement;
      delete g.IS_REACT_ACT_ENVIRONMENT;
    }
  });
});
