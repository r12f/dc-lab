import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDevice } from '../domain/device/factory';
import { installFakeDom, restoreFakeDomGlobals, type FakeDocument, type FakeElement } from '../test/dom';
import { clickButton } from '../test/ui';

let activeUnmount: (() => void) | null = null;

function installBrowserEnv(initialStorage: Record<string, string> = {}) {
  const { doc, container, restore } = installFakeDom();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(initialStorage)) {
    localStorage.setItem(k, v);
  }
  doc.defaultView.showDirectoryPicker = async () => {
    const abort = new Error('User aborted');
    abort.name = 'AbortError';
    throw abort;
  };
  doc.defaultView.showOpenFilePicker = async () => [];
  delete g.indexedDB;

  const confirms: string[] = [];
  let confirmResult = true;
  g.confirm = (msg: string) => {
    confirms.push(String(msg));
    return confirmResult;
  };
  doc.defaultView.confirm = g.confirm;

  return {
    container,
    doc,
    confirms,
    restore,
    setConfirmResult: (v: boolean) => {
      confirmResult = v;
    },
  };
}

async function mountFreshTopBar(env: { doc: FakeDocument; container: FakeElement }) {
  const [{ createRoot }, { useAppStore }, { TopBar }] = await Promise.all([
    import('react-dom/client'),
    import('../state/store'),
    import('../app/top-bar'),
  ]);
  const root = createRoot(env.container as unknown as Element);
  act(() => {
    root.render(<TopBar />);
  });
  activeUnmount = () => {
    act(() => {
      root.unmount();
    });
  };
  return { useAppStore, TopBar };
}

afterEach(async () => {
  activeUnmount?.();
  activeUnmount = null;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  vi.restoreAllMocks();
  restoreFakeDomGlobals();
});

describe('fresh page load and browser reload clean initial state', () => {
  it('starts clean on a fresh page load: no dirty indicator, no New discard prompt, and no beforeunload warning until edited', async () => {
    const env = installBrowserEnv();
    vi.resetModules();

    const { useAppStore } = await import('../state/store');
    const { TopBar } = await import('../app/top-bar');

    expect(useAppStore.getInitialState().project).toBe(useAppStore.getInitialState().savedProject);
    expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
    expect(useAppStore.getState().project.name).toBe('Untitled project');
    expect(useAppStore.getState().file).toBeUndefined();

    const ssrHtml = renderToStaticMarkup(<TopBar />);
    expect(ssrHtml).toContain('<span class="file-name">unsaved</span>');
    expect(ssrHtml).toContain('title="Not saved to a folder yet"');
    expect(ssrHtml).not.toContain('file-dirty');
    expect(ssrHtml).not.toContain('unsaved changes');

    await mountFreshTopBar(env);

    const getStatusEl = () => env.container.queryAll((el) => el.classList.contains('file-status'))[0]!;
    const getDirtyEls = () => env.container.queryAll((el) => el.classList.contains('file-dirty'));

    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatch('beforeunload').defaultPrevented).toBe(false);

    clickButton(env.container, 'New');
    expect(env.confirms).toEqual([]);
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatch('beforeunload').defaultPrevented).toBe(false);

    act(() => {
      useAppStore.getState().upsert('devices', newDevice('tor-sw-1'));
    });
    expect(getStatusEl().textContent).toBe('unsaved•');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet (unsaved changes)');
    expect(getDirtyEls()).toHaveLength(1);
    const unloadDirty = env.doc.defaultView.dispatch('beforeunload');
    expect(unloadDirty.defaultPrevented).toBe(true);
    expect(unloadDirty.returnValue).toBe('');

    act(() => {
      useAppStore.getState().undo();
    });
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatch('beforeunload').defaultPrevented).toBe(false);

    act(() => {
      useAppStore.getState().redo();
    });
    expect(getDirtyEls()).toHaveLength(1);

    env.setConfirmResult(false);
    clickButton(env.container, 'New');
    expect(env.confirms).toEqual(['Discard unsaved changes to the current project?']);
    expect(useAppStore.getState().project.devices).toHaveLength(1);
    expect(getDirtyEls()).toHaveLength(1);

    env.setConfirmResult(true);
    clickButton(env.container, 'New');
    expect(env.confirms).toEqual([
      'Discard unsaved changes to the current project?',
      'Discard unsaved changes to the current project?',
    ]);
    expect(useAppStore.getState().project.devices).toHaveLength(0);
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatch('beforeunload').defaultPrevented).toBe(false);
  });

  it('starts clean after a browser reload when localStorage holds persisted tab state or legacy v2 autosave', async () => {
    for (const persisted of [
      JSON.stringify({ state: { tab: 'layout' }, version: 3 }),
      JSON.stringify({
        state: {
          tab: 'topo',
          project: { schema: 'dc-lab/project@1', name: 'Legacy Autosaved', devices: [] },
        },
        version: 2,
      }),
    ]) {
      const env = installBrowserEnv({ 'dc-lab:autosave': persisted });
      vi.resetModules();

      const { useAppStore } = await mountFreshTopBar(env);

      const expectedTab = JSON.parse(persisted).state.tab as string;
      expect(useAppStore.getState().tab).toBe(expectedTab);
      expect(useAppStore.getState().project.name).toBe('Untitled project');
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);

      const statusEl = env.container.queryAll((el) => el.classList.contains('file-status'))[0]!;
      expect(statusEl.textContent).toBe('unsaved');
      expect(statusEl.getAttribute('title')).toBe('Not saved to a folder yet');
      expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);
      expect(env.doc.defaultView.dispatch('beforeunload').defaultPrevented).toBe(false);

      clickButton(env.container, 'New');
      expect(env.confirms).toEqual([]);

      activeUnmount?.();
      activeUnmount = null;
      env.restore();
    }
  });
});
