type ListenerEntry = { fn: (e: FakeDomEvent) => void; capture: boolean };

export interface DispatchInit {
  bubbles?: boolean;
  cancelable?: boolean;
  button?: number;
  buttons?: number;
  detail?: number;
  pointerId?: number;
  pointerType?: string;
  clientX?: number;
  clientY?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key?: string;
  isComposing?: boolean;
}

export interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  returnValue?: string;
  button: number;
  buttons: number;
  detail: number;
  pointerId: number;
  pointerType: string;
  clientX: number;
  clientY: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  key?: string;
  target: unknown;
  srcElement: unknown;
  currentTarget: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

export class FakeStyle {
  private readonly props = new Map<string, string>();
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
    return this.props.get(name) ?? (typeof this[name] === 'string' ? (this[name] as string) : '');
  }

  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return prev;
  }
}

export class FakeClassList {
  private set = new Set<string>();

  constructor(private readonly onChange: () => void) {}

  syncFrom(raw: string): void {
    this.set = new Set(raw.split(/\s+/).filter(Boolean));
  }

  toString(): string {
    return [...this.set].join(' ');
  }

  contains(cls: string): boolean {
    return this.set.has(cls);
  }

  add(...tokens: string[]): void {
    for (const t of tokens) {
      if (t) this.set.add(t);
    }
    this.onChange();
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.onChange();
  }
}

export class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  protected listeners = new Map<string, ListenerEntry[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get isConnected(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks ancestor chain to document root
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur === this.ownerDocument) return true;
    }
    return false;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1]! : null;
  }

  contains(other: unknown): boolean {
    for (let cur: FakeNode | null = other instanceof FakeNode ? other : null; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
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

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '') this.appendChild(new FakeText(String(v), this.ownerDocument));
  }

  addEventListener(type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = this.listeners.get(type);
    if (!list) return;
    for (const entry of [...list]) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }
}

class FakeText extends FakeNode {
  private data: string;

  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.data = text;
  }

  override get textContent(): string {
    return this.data;
  }

  override set textContent(v: string) {
    this.data = String(v);
  }

  get nodeValue(): string {
    return this.data;
  }

  set nodeValue(v: string) {
    this.data = String(v);
  }
}

class FakeComment extends FakeNode {
  constructor(_text: string, ownerDocument: FakeDocument) {
    super(8, '#comment', ownerDocument);
  }

  override get textContent(): string {
    return '';
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  let rest = selector.trim();
  if (!rest) return false;

  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!clsMatch) return false;
      if (!el.classList.contains(clsMatch[1]!)) return false;
      rest = rest.slice(clsMatch[0].length);
    } else if (rest.startsWith('#')) {
      const idMatch = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!idMatch) return false;
      if (el.getAttribute('id') !== idMatch[1]!) return false;
      rest = rest.slice(idMatch[0].length);
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return false;
      const inner = rest.slice(1, end);
      const eq = inner.indexOf('=');
      if (eq < 0) {
        if (!el.hasAttribute(inner.trim())) return false;
      } else {
        const attr = inner.slice(0, eq).trim();
        const val = inner
          .slice(eq + 1)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (el.getAttribute(attr) !== val) return false;
      }
      rest = rest.slice(end + 1);
    } else {
      return false;
    }
  }
  return true;
}

function splitDescendantParts(selector: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inBracket = false;
  let quote = '';
  for (const ch of selector.trim()) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[') {
      inBracket = true;
      current += ch;
    } else if (ch === ']') {
      inBracket = false;
      current += ch;
    } else if (!inBracket && /\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function escapeXmlAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style = new FakeStyle();
  dataset: Record<string, string> = {};
  disabled = false;
  readOnly = false;
  open = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  placeholder = '';
  href = '';
  download = '';
  type = '';
  accept = '';
  webkitdirectory = false;
  files: File[] | null = null;
  clientHeight = 800;
  scrollTop = 0;
  scrollLeft = 0;
  oninput: unknown = null;
  onchange: unknown = null;
  ontoggle: unknown = null;
  isContentEditable = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  private _hidden = false;
  private _value = '';
  private _selected = false;
  private _className = '';
  private attrs = new Map<string, string>();
  classList: FakeClassList;

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    super(1, isSvg ? tag : tag.toUpperCase(), ownerDocument);
    this.tagName = isSvg ? tag : tag.toUpperCase();
    this.namespaceURI = isSvg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml';
    this.type = this.tagName === 'INPUT' ? 'text' : '';
    this.classList = new FakeClassList(() => {
      this._className = this.classList.toString();
      if (this._className) this.attrs.set('class', this._className);
      else this.attrs.delete('class');
    });
  }

  get clientWidth(): number {
    return this.classList.contains('canvas-scroll') ? 820 : 900;
  }

  get hidden(): boolean {
    return this._hidden;
  }

  set hidden(v: boolean) {
    this._hidden = Boolean(v);
    if (this._hidden) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }

  get viewBox(): { baseVal: { x: number; y: number; width: number; height: number } } {
    const raw = this.attrs.get('viewBox') ?? '0 0 0 0';
    const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
    return { baseVal: { x, y, width, height } };
  }

  cloneNode(deep = false): FakeElement {
    const isSvg = this.namespaceURI === 'http://www.w3.org/2000/svg';
    const copy = new FakeElement(this.tagName, this.ownerDocument, isSvg);
    for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
    if (deep) {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) copy.appendChild(child.cloneNode(true));
        else if (child instanceof FakeText) copy.appendChild(new FakeText(child.nodeValue, this.ownerDocument));
      }
    }
    return copy;
  }

  serializeXml(): string {
    const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join('');
    if (!this.childNodes.length) return `<${this.tagName}${attrs}/>`;
    const inner = this.childNodes
      .map((c) => (c instanceof FakeElement ? c.serializeXml() : c instanceof FakeText ? escapeXmlText(c.nodeValue) : ''))
      .join('');
    return `<${this.tagName}${attrs}>${inner}</${this.tagName}>`;
  }
  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION' && this.parentElement?.tagName === 'SELECT' && !this.parentElement.multiple) {
      for (const sib of this.parentElement.options) {
        if (sib !== this) sib._selected = false;
      }
    }
    this._selected = next;
  }

  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      return sel ? sel.value : (this._value || (this.options[0]?.value ?? ''));
    }
    if (this.tagName === 'OPTION') {
      return this.attrs.has('value') ? this._value : this.textContent;
    }
    return this._value;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  set value(v: string) {
    const str = String(v);
    const changed = this._value !== str;
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o._selected = o.value === str;
      }
    } else if (changed && (this.tagName === 'TEXTAREA' || this.tagName === 'INPUT')) {
      this.selectionStart = str.length;
      this.selectionEnd = str.length;
    }
  }

  get defaultValue(): string {
    return this._value;
  }

  set defaultValue(v: string) {
    this._value = String(v);
  }

  get className(): string {
    return this._className;
  }

  set className(v: string) {
    this._className = String(v);
    this.classList.syncFrom(this._className);
    if (this._className) this.attrs.set('class', this._className);
    else this.attrs.delete('class');
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList.syncFrom(str);
    } else if (name === 'disabled') {
      this.disabled = true;
    } else if (name.toLowerCase() === 'readonly') {
      this.readOnly = true;
    } else if (name === 'checked') {
      this.checked = true;
    } else if (name === 'open') {
      this.open = true;
    } else if (name === 'value') {
      this._value = str;
    } else if (name === 'type') {
      this.type = str;
    } else if (name === 'placeholder') {
      this.placeholder = str;
    } else if (name === 'hidden') {
      this._hidden = true;
    } else if (name === 'webkitdirectory') {
      this.webkitdirectory = true;
    } else if (name === 'contenteditable') {
      this.isContentEditable = str === 'true' || str === '';
    }
  }

  get attributes(): { name: string; value: string }[] {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    } else if (name.toLowerCase() === 'readonly') {
      this.readOnly = false;
    } else if (name === 'checked') {
      this.checked = false;
    } else if (name === 'open') {
      this.open = false;
    } else if (name === 'placeholder') {
      this.placeholder = '';
    } else if (name === 'hidden') {
      this._hidden = false;
    }
  }

  matchesSelector(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => this.matchesSelector(part));
    }
    const parts = splitDescendantParts(trimmed);
    if (parts.length === 0) return false;
    if (!matchesSimpleSelector(this, parts[parts.length - 1]!)) return false;
    let cursor: FakeElement | null = this.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      let matched = false;
      while (cursor) {
        if (matchesSimpleSelector(cursor, parts[i]!)) {
          matched = true;
          cursor = cursor.parentElement;
          break;
        }
        cursor = cursor.parentElement;
      }
      if (!matched) return false;
    }
    return true;
  }

  closest(sel: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks ancestor chain starting at this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.matchesSelector(sel)) return cur;
    }
    return null;
  }

  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  querySelectorAll(sel: string): FakeElement[] {
    return this.queryAll((el) => el.matchesSelector(sel));
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }

  setPointerCapture(pointerId: number): void {
    this.ownerDocument.pointerCaptures.set(pointerId, this);
  }

  releasePointerCapture(pointerId: number): void {
    if (this.ownerDocument.pointerCaptures.get(pointerId) === this) {
      this.ownerDocument.pointerCaptures.delete(pointerId);
    }
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.ownerDocument.pointerCaptures.get(pointerId) === this;
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, toJSON: () => ({}) };
  }

  getScreenCTM() {
    const svg = this.tagName.toLowerCase() === 'svg' ? this : this.closest('svg');
    if (!svg) return null;
    const vbRaw = svg.getAttribute('viewBox');
    if (!vbRaw) return null;
    const parts = vbRaw.trim().split(/\s+/).map(Number);
    const vbX = parts[0] ?? 0;
    const vbY = parts[1] ?? 0;
    const vbW = parts[2] ?? 0;
    const widthAttr = Number(svg.getAttribute('width'));
    const zoomEl = svg.closest('.canvas-zoom');
    const rawZoom = zoomEl ? Number(zoomEl.style.zoom) : NaN;
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const scale = (widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 1) * zoom;

    let tx = 0;
    let ty = 0;
    let rotDeg = 0;
    const ancestors: FakeElement[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks ancestor chain up to owning svg
    for (let cur: FakeElement | null = this; cur && cur !== svg; cur = cur.parentElement) {
      ancestors.push(cur);
    }
    ancestors.reverse();
    for (const el of ancestors) {
      const tr = el.getAttribute('transform') ?? '';
      for (const token of tr.matchAll(/(translate|rotate)\(([^)]+)\)/g)) {
        const kind = token[1];
        const nums = token[2]!.trim().split(/[\s,]+/).map(Number);
        if (kind === 'translate') {
          const dx = nums[0] ?? 0;
          const dy = nums[1] ?? 0;
          const rad = (rotDeg * Math.PI) / 180;
          tx += dx * Math.cos(rad) - dy * Math.sin(rad);
          ty += dx * Math.sin(rad) + dy * Math.cos(rad);
        } else if (kind === 'rotate') {
          rotDeg = (rotDeg + (nums[0] ?? 0)) % 360;
        }
      }
    }
    const rad = (rotDeg * Math.PI) / 180;
    const cos = Math.round(Math.cos(rad));
    const sin = Math.round(Math.sin(rad));
    const a = scale * cos;
    const b = scale * sin;
    const c = -scale * sin;
    const d = scale * cos;
    const e = (tx - vbX) * scale;
    const f = (ty - vbY) * scale;
    return {
      a,
      b,
      c,
      d,
      e,
      f,
      inverse() {
        const det = a * d - b * c;
        return {
          a: d / det,
          b: -b / det,
          c: -c / det,
          d: a / det,
          e: (c * f - d * e) / det,
          f: (b * e - a * f) / det,
        };
      },
    };
  }

  focus(): void {
    const prev = this.ownerDocument.activeElement;
    if (prev && prev !== this) {
      this.ownerDocument.activeElement = this;
      prev.dispatch('blur', { bubbles: false });
      prev.dispatch('focusout', { bubbles: true });
    } else {
      this.ownerDocument.activeElement = this;
    }
    this.dispatch('focus', { bubbles: false });
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatch('blur', { bubbles: false });
    this.dispatch('focusout', { bubbles: true });
  }

  click(): void {
    this.ownerDocument.onInputClick?.(this);
    this.dispatch('click', { bubbles: true });
  }

  dispatch(type: string, init: DispatchInit = {}): FakeDomEvent {
    const bubbles = init.bubbles ?? true;
    const cancelable = init.cancelable ?? true;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks ancestor chain starting at this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles,
      cancelable,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? 0,
      detail: init.detail ?? (type === 'dblclick' ? 2 : 1),
      pointerId: init.pointerId ?? 1,
      pointerType: init.pointerType ?? 'mouse',
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      ctrlKey: Boolean(init.ctrlKey),
      metaKey: Boolean(init.metaKey),
      shiftKey: Boolean(init.shiftKey),
      altKey: Boolean(init.altKey),
      isComposing: Boolean(init.isComposing),
      key: init.key,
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
    if (this.disabled) return ev;
    ev.currentTarget = this.ownerDocument.defaultView;
    this.ownerDocument.dispatchWindowEvent(type, ev, true);
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i]!;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i]!;
        chain[i]!.invokeListeners(type, false, ev);
      }
      if (!stopped) {
        ev.currentTarget = this.ownerDocument.defaultView;
        this.ownerDocument.dispatchWindowEvent(type, ev, false);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
      this.invokeListeners(type, false, ev);
    }
    return ev;
  }
}

class FakeIFrameElement extends FakeElement {}
class FakePointerEvent {}

const DEFAULT_THEME_VARS: Record<string, string> = {
  '--canvas-paper': '#ffffff',
  '--canvas-ink': '#111827',
  '--canvas-ink-muted': '#6b7280',
  '--canvas-frame': '#e5e7eb',
  '--canvas-frame-text': '#1f2937',
  '--canvas-slot': '#f9fafb',
  '--canvas-selection': '#2563eb',
  '--general-accent': '#2563eb',
  '--status-danger': '#dc2626',
  '--lay-rack-it0': '#a9c8ff',
  '--lay-rack-it0-line': '#5b8ef0',
  '--lay-rack-it0-text': '#14275e',
  '--lay-trace0': '#26c49b',
};

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function lowestCommonInclusiveAncestor(a: FakeElement, b: FakeElement): FakeElement | null {
  const ancestorsA = new Set<FakeNode>();
  for (let cur: FakeNode | null = a; cur; cur = cur.parentNode) {
    ancestorsA.add(cur);
  }
  for (let cur: FakeNode | null = b; cur; cur = cur.parentNode) {
    if (ancestorsA.has(cur) && cur instanceof FakeElement) return cur;
  }
  return null;
}

export class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  onchange: null = null;
  ontoggle: null = null;
  onInputClick?: (el: FakeElement) => void;
  pointerCaptures = new Map<number, FakeElement>();
  defaultView: Record<string, unknown> & {
    dispatch(type: string, init?: DispatchInit): FakeDomEvent;
  };
  private windowListeners = new Map<string, ListenerEntry[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = {
      document: this,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLDetailsElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      PointerEvent: FakePointerEvent,
      SVGElement: FakeElement,
      ResizeObserver: FakeResizeObserver,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      navigator: { userAgent: 'node' },
      getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }),
      addEventListener: (type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.windowListeners.get(type) ?? [];
        list.push({ fn, capture });
        this.windowListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.windowListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (type: string, init: DispatchInit = {}) => {
        const ev: FakeDomEvent = {
          type,
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          button: init.button ?? 0,
          buttons: init.buttons ?? 0,
          detail: init.detail ?? 1,
          pointerId: init.pointerId ?? 1,
          pointerType: init.pointerType ?? 'mouse',
          clientX: init.clientX ?? 0,
          clientY: init.clientY ?? 0,
          ctrlKey: Boolean(init.ctrlKey),
          metaKey: Boolean(init.metaKey),
          shiftKey: Boolean(init.shiftKey),
          altKey: Boolean(init.altKey),
          isComposing: Boolean(init.isComposing),
          key: init.key,
          target: this.body,
          srcElement: this.body,
          currentTarget: this.defaultView,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        this.dispatchWindowEvent(type, ev, false);
        return ev;
      },
      confirm: () => true,
      alert: () => {},
      requestAnimationFrame: (cb: (t: number) => void) => {
        const id = setTimeout(() => {
          pendingRafs.delete(id);
          cb(0);
        }, 0);
        pendingRafs.add(id);
        return id;
      },
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
        pendingRafs.delete(id);
        clearTimeout(id);
      },
    };
  }

  dispatchWindowEvent(type: string, ev: FakeDomEvent, capture = false): void {
    const list = this.windowListeners.get(type);
    if (!list) return;
    for (const entry of [...list]) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns.includes('svg'));
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }

  createComment(text: string): FakeComment {
    return new FakeComment(text, this);
  }

  browserPointerClickSequence(
    downTarget: FakeElement,
    opts: {
      pointerId?: number;
      clickCount?: 1 | 2;
      fromX?: number;
      fromY?: number;
      moves?: ReadonlyArray<{ x: number; y: number; uncapturedHitTarget?: FakeElement }>;
      upHitTarget?: FakeElement;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
    } = {},
  ): { upTarget: FakeElement; clickTarget: FakeElement | null } {
    const pointerId = opts.pointerId ?? 1;
    const clickCount = opts.clickCount ?? 1;
    const fromX = opts.fromX ?? 200;
    const fromY = opts.fromY ?? 200;
    const mods = {
      ctrlKey: opts.ctrlKey,
      metaKey: opts.metaKey,
      shiftKey: opts.shiftKey,
    };

    downTarget.dispatch('pointerdown', {
      pointerId,
      button: 0,
      buttons: 1,
      detail: 0,
      clientX: fromX,
      clientY: fromY,
      ...mods,
    });

    let lastX = fromX;
    let lastY = fromY;
    for (const step of opts.moves ?? []) {
      lastX = step.x;
      lastY = step.y;
      const moveTarget = this.pointerCaptures.get(pointerId) ?? step.uncapturedHitTarget ?? downTarget;
      moveTarget.dispatch('pointermove', {
        pointerId,
        button: -1,
        buttons: 1,
        detail: 0,
        clientX: lastX,
        clientY: lastY,
        ...mods,
      });
    }

    const upTarget = this.pointerCaptures.get(pointerId) ?? opts.upHitTarget ?? downTarget;
    upTarget.dispatch('pointerup', {
      pointerId,
      button: 0,
      buttons: 0,
      detail: 0,
      clientX: lastX,
      clientY: lastY,
      ...mods,
    });
    this.pointerCaptures.delete(pointerId);

    const clickTarget = lowestCommonInclusiveAncestor(downTarget, upTarget);
    if (clickTarget) {
      clickTarget.dispatch('click', {
        button: 0,
        buttons: 0,
        detail: clickCount,
        clientX: lastX,
        clientY: lastY,
        ...mods,
      });
      if (clickCount === 2) {
        clickTarget.dispatch('dblclick', {
          button: 0,
          buttons: 0,
          detail: 2,
          clientX: lastX,
          clientY: lastY,
          ...mods,
        });
      }
    }
    return { upTarget, clickTarget };
  }
}

const savedGlobals = new Map<string, unknown>();
const pendingRafs = new Set<ReturnType<typeof setTimeout>>();

const GLOBAL_KEYS = [
  'window',
  'document',
  'localStorage',
  'indexedDB',
  'confirm',
  'alert',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'HTMLDetailsElement',
  'HTMLIFrameElement',
  'PointerEvent',
  'Element',
  'Node',
  'SVGElement',
  'ResizeObserver',
  'getComputedStyle',
  'XMLSerializer',
  'DOMRect',
  'DOMPoint',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

export interface InstalledFakeDom {
  doc: FakeDocument;
  container: FakeElement;
  restore(): void;
}

export function installFakeDom(): InstalledFakeDom {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => {
      mem.clear();
    },
  };
  const g = globalThis as Record<string, unknown>;
  for (const k of GLOBAL_KEYS) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  doc.defaultView.localStorage = storage;
  g.window = doc.defaultView;
  g.document = doc;
  g.localStorage = storage;
  g.confirm = doc.defaultView.confirm;
  g.alert = doc.defaultView.alert;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLDetailsElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.PointerEvent = FakePointerEvent;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.SVGElement = FakeElement;
  g.ResizeObserver = FakeResizeObserver;
  g.getComputedStyle = () => ({
    fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif',
    getPropertyValue: (name: string) => DEFAULT_THEME_VARS[name] ?? '#111827',
  });
  g.XMLSerializer = class {
    serializeToString(node: FakeElement): string {
      return node.serializeXml();
    }
  };
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;
  g.DOMRect =
    g.DOMRect ??
    class DOMRectPolyfill {
      x: number;
      y: number;
      width: number;
      height: number;
      left: number;
      top: number;
      right: number;
      bottom: number;
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
        this.left = x;
        this.top = y;
        this.right = x + width;
        this.bottom = y + height;
      }
    };
  g.DOMPoint =
    g.DOMPoint ??
    class DOMPointPolyfill {
      x: number;
      y: number;
      constructor(x = 0, y = 0) {
        this.x = x;
        this.y = y;
      }
      matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
        return new DOMPointPolyfill(
          m.a * this.x + m.c * this.y + m.e,
          m.b * this.x + m.d * this.y + m.f,
        );
      }
    };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, container, restore: restoreFakeDomGlobals };
}

export function restoreFakeDomGlobals(): void {
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
}
