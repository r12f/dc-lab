import { StrictMode, act, isValidElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach } from 'vitest';
import { emptyProject, type Project } from '../domain/project/types';
import type { AppState } from '../state/store';
import type { ModuleTab } from '../state/ui-slice';
import { FakeDocument, FakeElement, installFakeDom } from './dom';

export interface MountedView {
  doc: FakeDocument;
  container: FakeElement;
  rerender(element: ReactElement): void;
  unmount(): void;
}

export interface MountedModuleView extends MountedView {
  getState(): AppState;
}

export interface RenderOptions {
  strictMode?: boolean;
}

export interface RenderModuleOptions extends RenderOptions {
  project?: Project;
  tab?: ModuleTab;
  selected?: Partial<Record<ModuleTab, string | undefined>>;
}

interface ActiveMount {
  unmountRoot(): void;
  restoreStore(): void;
  restoreDom(): void;
}

const nativeSetImmediate: ((cb: () => void) => unknown) | undefined =
  typeof (globalThis as { setImmediate?: unknown }).setImmediate === 'function'
    ? (globalThis as unknown as { setImmediate: (cb: () => void) => unknown }).setImmediate
    : undefined;

const activeUnmounts = new Set<ActiveMount>();
const pendingDomRestores = new Set<() => void>();

export async function drainReactScheduler(): Promise<void> {
  await Promise.resolve();
  if (nativeSetImmediate) {
    await new Promise<void>((resolve) => {
      nativeSetImmediate(resolve);
    });
    await new Promise<void>((resolve) => {
      nativeSetImmediate(resolve);
    });
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function unmountEntry(entry: ActiveMount): void {
  activeUnmounts.delete(entry);
  entry.unmountRoot();
  entry.restoreStore();
  pendingDomRestores.add(entry.restoreDom);
}

export function cleanup(): void {
  for (const entry of [...activeUnmounts]) {
    unmountEntry(entry);
  }
}

afterEach(async () => {
  cleanup();
  if (pendingDomRestores.size === 0) return;
  const restores = [...pendingDomRestores];
  pendingDomRestores.clear();
  await drainReactScheduler();
  for (const restoreDom of restores) restoreDom();
});

function wrapStrict(element: ReactElement, strictMode?: boolean): ReactElement {
  return strictMode ? <StrictMode>{element}</StrictMode> : element;
}

export async function render(element: ReactElement, options: RenderOptions = {}): Promise<MountedView> {
  const { doc, container, restore } = installFakeDom();
  const { createRoot } = await import('react-dom/client');
  const root: Root = createRoot(container as unknown as Element);

  act(() => {
    root.render(wrapStrict(element, options.strictMode));
  });

  let unmounted = false;
  let restored = false;
  const unmountRoot = () => {
    if (unmounted) return;
    unmounted = true;
    act(() => {
      root.unmount();
    });
  };
  const restoreOnce = () => {
    if (restored) return;
    restored = true;
    restore();
  };
  const entry: ActiveMount = { unmountRoot, restoreStore: () => {}, restoreDom: restoreOnce };
  const unmount = () => {
    unmountEntry(entry);
  };
  activeUnmounts.add(entry);

  return {
    doc,
    container,
    rerender(next: ReactElement) {
      act(() => {
        root.render(wrapStrict(next, options.strictMode));
      });
    },
    unmount,
  };
}

export async function renderModule(
  element: ReactElement | (() => ReactElement | Promise<ReactElement>),
  options: RenderModuleOptions = {},
): Promise<MountedModuleView> {
  const { doc, container, restore } = installFakeDom();
  const [{ createRoot }, { useAppStore }, { useLayoutSession }, resolvedElement] = await Promise.all([
    import('react-dom/client'),
    import('../state/store'),
    import('../state/layout-session'),
    typeof element === 'function' ? element() : element,
  ]);
  const prev = useAppStore.getState();
  const prevSnapshot = {
    project: structuredClone(prev.project),
    tab: prev.tab,
    selected: { ...prev.selected },
    file: prev.file,
    savedProject: structuredClone(prev.savedProject),
    past: [...prev.past],
    future: [...prev.future],
  };
  const prevLayout = useLayoutSession.getState();
  const prevLayoutSnapshot = {
    mode: prevLayout.mode,
    hiddenView: new Set(prevLayout.hiddenView),
    picked: prevLayout.picked,
    coloByLayout: { ...prevLayout.coloByLayout },
    coloSubSelected: prevLayout.coloSubSelected,
    scoped: { ...prevLayout.scoped },
  };

  useAppStore.getState().setProject(options.project ? structuredClone(options.project) : emptyProject());
  useLayoutSession.getState().reset();
  if (options.tab) {
    useAppStore.getState().setTab(options.tab);
  }
  if (options.selected) {
    for (const [tab, id] of Object.entries(options.selected)) {
      useAppStore.getState().select(tab as ModuleTab, id);
    }
  }

  const root: Root = createRoot(container as unknown as Element);
  act(() => {
    root.render(wrapStrict(resolvedElement, options.strictMode));
  });

  let unmounted = false;
  let storeRestored = false;
  let domRestored = false;
  const unmountRoot = () => {
    if (unmounted) return;
    unmounted = true;
    act(() => {
      root.unmount();
    });
  };
  const restoreStoreOnce = () => {
    if (storeRestored) return;
    storeRestored = true;
    useAppStore.setState(prevSnapshot);
    useLayoutSession.setState(prevLayoutSnapshot);
  };
  const restoreDomOnce = () => {
    if (domRestored) return;
    domRestored = true;
    restore();
  };
  const entry: ActiveMount = { unmountRoot, restoreStore: restoreStoreOnce, restoreDom: restoreDomOnce };
  const unmount = () => {
    unmountEntry(entry);
  };
  activeUnmounts.add(entry);

  return {
    doc,
    container,
    getState: () => useAppStore.getState(),
    rerender(next: ReactElement) {
      act(() => {
        root.render(wrapStrict(next, options.strictMode));
      });
    },
    unmount,
  };
}

export function click(el: FakeElement): void {
  act(() => {
    el.click();
  });
}

export function findAllByText(scope: FakeElement, text: string | RegExp, tag?: string): FakeElement[] {
  const wantTag = tag?.toUpperCase();
  const matches = (raw: string) => (typeof text === 'string' ? raw.trim() === text : text.test(raw));
  return scope.queryAll((el) => (!wantTag || el.tagName === wantTag) && matches(el.textContent));
}

export function findByText(scope: FakeElement, text: string | RegExp, tag?: string): FakeElement | undefined {
  return findAllByText(scope, text, tag)[0];
}

export function findButtonByText(scope: FakeElement, text: string): FakeElement | undefined {
  return findByText(scope, text, 'button');
}

export function clickButton(
  scope: FakeElement,
  textOrPred: string | ((el: FakeElement) => boolean),
  description?: string,
): FakeElement {
  const btn =
    typeof textOrPred === 'string'
      ? findButtonByText(scope, textOrPred)
      : scope.queryAll((el) => el.tagName === 'BUTTON' && textOrPred(el))[0];
  if (!btn) {
    const label = description ?? (typeof textOrPred === 'string' ? `button "${textOrPred}"` : 'matching button');
    throw new Error(`Missing ${label}`);
  }
  if (btn.disabled) {
    const label = description ?? (typeof textOrPred === 'string' ? `button "${textOrPred}"` : 'matching button');
    throw new Error(`Button is disabled: ${label}`);
  }
  click(btn);
  return btn;
}

function setNativeValue(el: FakeElement, value: string): void {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(el, value);
}

export function setInputValue(input: FakeElement, value: string): void {
  act(() => {
    setNativeValue(input, value);
    input.dispatch('input', { bubbles: true });
  });
}

export function typeText(input: FakeElement, text: string): void {
  setInputValue(input, '');
  for (const ch of text) {
    setInputValue(input, input.value + ch);
  }
}

export function setSelectValue(select: FakeElement, value: string): void {
  act(() => {
    setNativeValue(select, value);
    select.dispatch('change', { bubbles: true });
  });
}

export function setCheckbox(checkbox: FakeElement, checked: boolean): void {
  act(() => {
    checkbox.checked = checked;
    checkbox.dispatch('click', { bubbles: true });
    checkbox.dispatch('change', { bubbles: true });
  });
}

export function findByLabel(
  scope: FakeElement,
  labelText: string,
  controlTag: 'input' | 'select' | 'textarea' = 'input',
  opts: { exact?: boolean } = {},
): FakeElement | undefined {
  const exact = opts.exact ?? false;
  const lbl = scope.queryAll((el) => {
    if (el.tagName !== 'LABEL') return false;
    const fieldLabel = el.queryAll((s) => s.classList.contains('field-label'))[0]?.textContent ?? el.firstChild?.textContent ?? '';
    const trimmed = fieldLabel.trim();
    return exact ? trimmed === labelText : trimmed.startsWith(labelText);
  })[0];
  return lbl?.querySelector(controlTag) ?? undefined;
}

export function selectOptionsOf(select: FakeElement): string[];
export function selectOptionsOf(html: string, ariaLabel: string): string[];
export function selectOptionsOf(target: FakeElement | string, ariaLabel?: string): string[] {
  if (typeof target === 'string') {
    const escaped = (ariaLabel ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`<select[^>]*aria-label="${escaped}"[^>]*>([\\s\\S]*?)<\\/select>`).exec(target);
    if (!match) return [];
    return [...match[1]!.matchAll(/<option[^>]*>([\s\S]*?)<\/option>/g)].map((m) => m[1]!);
  }
  return target.options.map((o) => o.textContent.trim());
}

export function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}
