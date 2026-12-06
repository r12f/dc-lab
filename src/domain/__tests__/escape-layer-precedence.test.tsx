import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { afterEach, describe, expect, it } from 'vitest';
import { FolderProblemsDialog, SaveConflictDialog } from '../../app/project-folder-dialogs';
import { useMaximize } from '../../state/maximize';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

let unmountActiveRoot: (() => Promise<void>) | null = null;
let resetStoreForCleanup: (() => void) | null = null;

afterEach(async () => {
  if (unmountActiveRoot) {
    await unmountActiveRoot();
    unmountActiveRoot = null;
  }
  useMaximize.getState().setMaximized(false);
  if (resetStoreForCleanup) {
    resetStoreForCleanup();
    resetStoreForCleanup = null;
  }
  restoreFakeDomGlobals();
});

function isVisible(el: FakeElement): boolean {
  for (let cur: FakeElement | null = el; cur; cur = cur.parentElement) {
    if ((cur as unknown as { hidden?: boolean }).hidden === true || cur.hasAttribute('hidden')) {
      return false;
    }
  }
  return true;
}

function clickVisibleButton(
  container: FakeElement,
  pred: (el: FakeElement) => boolean,
  description: string,
): FakeElement {
  const btn = container.queryAll((el) => el.tagName === 'BUTTON' && isVisible(el) && pred(el))[0];
  expect(btn, `Expected visible button: ${description}`).toBeDefined();
  btn!.click();
  return btn!;
}

function installAppDom() {
  const env = installFakeDom();
  env.doc.defaultView.innerWidth = 1440;
  env.doc.defaultView.innerHeight = 900;
  env.doc.defaultView.getSelection = () => ({
    anchorNode: null,
    anchorOffset: 0,
    focusNode: null,
    focusOffset: 0,
  });
  const patchElement = <T extends FakeElement>(el: T): T => {
    const style = el.style as Record<string, unknown>;
    if (typeof style.setProperty !== 'function') {
      style.setProperty = (k: string, v: string) => {
        style[k] = String(v);
      };
    }
    const rec = el as unknown as { dataset?: Record<string, string> };
    if (!rec.dataset) rec.dataset = {};
    if (el.tagName === 'INPUT' && !el.type) el.type = 'text';
    return el;
  };
  patchElement(env.doc.documentElement);
  patchElement(env.doc.body);
  patchElement(env.container);
  const origCreate = env.doc.createElement.bind(env.doc);
  env.doc.createElement = (tag: string) => patchElement(origCreate(tag));
  return env;
}

describe('Escape UI layer stack precedence across dialogs, dropdown menus, tooltips, maximize, and selections', () => {
  it('closes Generate DC Layout and toolbar/topbar menus on first Escape without clearing Topo Builder group/link selection or maximized state', async () => {
    const { doc, container } = installAppDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');

    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = async () => {
      act(() => {
        root.unmount();
      });
    };

    await act(async () => {
      root.render(<App />);
    });

    const pressEscape = (target: FakeElement = doc.body) =>
      target.dispatch('keydown', { key: 'Escape', bubbles: true });

    const inspText = () =>
      container.queryAll((el) => el.classList.contains('topo-insp'))[0]?.textContent ?? '';
    const openDialogs = () =>
      container.queryAll((el) => el.getAttribute('role') === 'dialog' && isVisible(el));
    const openMenus = () =>
      container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));

    // 1. Switch to `Topo Builder`, create a new topology, and click the `server` group box.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    });
    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New topology',
      );
    });

    const selectServerGroup = () => {
      const serverHeading = container.queryAll(
        (el) => el.tagName === 'text' && el.textContent.startsWith('server · '),
      )[0];
      expect(serverHeading, 'Expected server group heading on diagram').toBeDefined();
      serverHeading!.click();
    };

    act(() => {
      selectServerGroup();
    });
    expect(inspText()).toContain('Device set group');
    expect(inspText()).not.toContain('DC spec');

    // 2. Open `Generate Layout` while `server` is selected; first `Escape` closes the modal and keeps `server` selected.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    });
    expect(openDialogs()).toHaveLength(1);
    expect(openDialogs()[0]!.textContent).toContain('Generate DC Layout');

    act(() => {
      const ev = pressEscape();
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(openDialogs()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');
    expect(inspText()).not.toContain('DC spec');

    // 3. Re-open `Generate Layout`, focus `Layout name` `<input>` inside the modal, and press `Escape` on that input:
    //    modal still closes immediately on first press while preserving `server` selection.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout again');
    });
    const layoutNameInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Layout name',
    )[0];
    expect(layoutNameInput).toBeDefined();
    act(() => {
      layoutNameInput!.focus();
      const ev = pressEscape(layoutNameInput!);
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(openDialogs()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    // 4. Open `Groups ▾`, `+ New` (canvas toolbar), and `Open ▾` (top bar) in turn:
    //    each `Escape` closes only that menu while keeping `server` selected.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Groups ▾', 'Groups menu');
    });
    expect(openMenus()).toHaveLength(1);
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === '+ New',
        '+ New menu on topo toolbar',
      );
    });
    expect(openMenus()).toHaveLength(1);
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Open menu', 'TopBar Open menu');
    });
    expect(openMenus()).toHaveLength(1);
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    // 5. Typing in a `<Draft>` input (`Role`) and pressing `Escape` reverts the draft without clearing selection.
    const roleInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Role',
    )[0];
    expect(roleInput).toBeDefined();
    expect(roleInput!.value).toBe('server');
    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    act(() => {
      roleInput!.focus();
      nativeValueSetter.call(roleInput!, 'edited-role');
      roleInput!.dispatch('input', { bubbles: true });
    });
    act(() => {
      const ev = pressEscape(roleInput!);
      expect(ev.defaultPrevented).toBe(false);
    });
    expect(roleInput!.value).toBe('server');
    expect(inspText()).toContain('Device set group');

    // 6. Maximize while `server` is selected, open `Groups ▾`, then peel off one layer per `Escape`:
    //    menu -> maximize -> selection.
    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize topo');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Groups ▾', 'Groups menu while maximized');
    });
    expect(openMenus()).toHaveLength(1);

    // 1st Escape: closes `Groups ▾`, stays maximized, keeps `server` selected.
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(inspText()).toContain('Device set group');

    // Also open `Generate Layout` while maximized + selected -> 1st Escape closes modal, stays maximized & selected.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout while maximized');
    });
    expect(openDialogs()).toHaveLength(1);
    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(inspText()).toContain('Device set group');

    // Next Escape: restores panels (`maximized -> false`) while keeping `server` selected.
    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(inspText()).toContain('Device set group');

    // Final Escape: clears `server` selection -> inspector returns to `DC spec`.
    act(() => {
      pressEscape();
    });
    expect(inspText()).toContain('DC spec');

    // 7. Selecting a topology link and opening `Generate Layout` likewise closes the modal on first Escape without deselecting the link.
    const linkHitPath = container.queryAll(
      (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent',
    )[0];
    expect(linkHitPath, 'Expected clickable link hit path').toBeDefined();
    act(() => {
      linkHitPath!.click();
    });
    expect(inspText()).toContain('Link');
    expect(inspText()).not.toContain('DC spec');

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout with link selected');
    });
    expect(openDialogs()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(inspText()).toContain('Link');

    act(() => {
      pressEscape();
    });
    expect(inspText()).toContain('DC spec');
  });

  it('dismisses Cabling filter menus and maximized view one layer at a time without wiping selected endpoints or highlighted cable runs', async () => {
    const { doc, container } = installAppDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');

    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = async () => {
      act(() => {
        root.unmount();
      });
    };

    await act(async () => {
      root.render(<App />);
    });

    const pressEscape = () => doc.body.dispatch('keydown', { key: 'Escape', bubbles: true });
    const openMenus = () =>
      container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));
    const cablingBarText = () =>
      container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';
    const assignBtnText = () =>
      container
        .queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.cabling-bar') !== null && el.textContent.trim().startsWith('Assign'),
        )[0]
        ?.textContent.trim() ?? '';
    const focusVeils = () =>
      container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');

    // 1. Switch to `Rack Designer`, create a design, add Switch + PDU from palette, and switch to `Cabling`.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Rack Designer', 'Rack Designer tab');
    });
    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New rack design',
      );
    });
    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar') !== null && el.textContent.trim() === 'Create',
        'Create rack design',
      );
    });

    const addFromPalette = (deviceName: string) => {
      const row = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes(deviceName),
      )[0];
      expect(row, `Expected palette item: ${deviceName}`).toBeDefined();
      row!.dispatch('dblclick', { bubbles: true });
    };

    act(() => {
      addFromPalette('64x800G OSFP Switch (2PSU)');
    });
    act(() => {
      addFromPalette('0U 3-Phase PDU 34.6kW 415V 60A');
    });

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling',
        'Cabling view',
      );
    });

    const placements = useAppStore.getState().project.rackDesigns[0]!.placements;
    const sw1 = placements.find((p) => p.label === 'SW1')!;
    const pdu1 = placements.find((p) => p.label === 'PDU1')!;
    expect(sw1).toBeDefined();
    expect(pdu1).toBeDefined();

    const clickPort = (placementId: string, portPrefix: string) => {
      const rect = container.queryAll(
        (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${placementId}|${portPrefix}`),
      )[0];
      expect(rect, `Expected port rect ${placementId}|${portPrefix}`).toBeDefined();
      rect!.dispatch('pointerdown', { bubbles: true, button: 0 });
      doc.defaultView.dispatch('pointerup', { bubbles: true });
    };

    // 2. Select `PDU1 bank-a-c19/1` and `SW1 psu/1` (`A 1 · B 1`, `Assign 1 cable`).
    act(() => {
      clickPort(pdu1.id, 'bank-a-c19/1|');
    });
    act(() => {
      clickPort(sw1.id, 'psu/1|');
    });
    expect(cablingBarText()).toContain('A 1 · B 1');
    expect(assignBtnText()).toBe('Assign 1 cable');

    // 3. Maximize (`⤢`) and open `Devices 2/2 ▾`:
    //    1st Escape closes `Devices 2/2 ▾` ONLY; `Views 2/2 ▾` + Escape closes `Views 2/2 ▾` ONLY;
    //    next Escape restores panels (`maximized -> false`) while keeping `A 1 · B 1`;
    //    final Escape clears `A 1 · B 1` -> `A 0 · B 0`.
    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize Cabling');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim().startsWith('Devices '), 'Devices filter menu');
    });
    expect(openMenus()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(cablingBarText()).toContain('A 1 · B 1');
    expect(assignBtnText()).toBe('Assign 1 cable');

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim().startsWith('Views '), 'Views filter menu');
    });
    expect(openMenus()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(cablingBarText()).toContain('A 1 · B 1');
    expect(assignBtnText()).toBe('Assign 1 cable');

    // Restore panels via Escape: selection STILL preserved!
    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(cablingBarText()).toContain('A 1 · B 1');
    expect(assignBtnText()).toBe('Assign 1 cable');

    // Clear selection via Escape once panels are restored and no menu is open:
    act(() => {
      pressEscape();
    });
    expect(cablingBarText()).toContain('A 0 · B 0');
    expect(assignBtnText()).toBe('Assign');

    // 4. Assign a cable run so it is highlighted (`focusVeils` = 1), maximize, open `Cables 1/1 ▾`,
    //    and verify 3 sequential Escapes peel off: menu -> maximize -> highlighted cable run.
    act(() => {
      clickPort(pdu1.id, 'bank-a-c19/1|');
    });
    act(() => {
      clickPort(sw1.id, 'psu/1|');
    });
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Assign 1 cable', 'Assign 1 cable');
    });
    expect(focusVeils()).toHaveLength(1);

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize with highlighted cable');
    });
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim().startsWith('Cables '), 'Cables filter menu');
    });
    expect(openMenus()).toHaveLength(1);

    // 1st Escape: closes `Cables 1/1 ▾`, keeps maximized and highlighted run.
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(focusVeils()).toHaveLength(1);

    // 2nd Escape: exits maximized, keeps highlighted run.
    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(focusVeils()).toHaveLength(1);

    // 3rd Escape: clears highlighted cable run.
    act(() => {
      pressEscape();
    });
    expect(focusVeils()).toHaveLength(0);
  });

  it('keeps DC Layout maximized when closing + Add ▾ or View ▾ with Escape, and orders modal dialogs above FloatingMenu and InfoTip', async () => {
    const { doc, container } = installAppDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');

    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    let showConflict = false;
    let showProblems = false;

    function Harness() {
      return (
        <>
          <App />
          {showConflict && (
            <SaveConflictDialog
              folderName="acme-dc"
              files={['layouts/default.json']}
              onReload={() => {}}
              onOverwrite={() => {}}
              onCancel={() => {
                showConflict = false;
                rerender();
              }}
            />
          )}
          {showProblems && (
            <FolderProblemsDialog
              folderName="acme-dc"
              problems={[{ kind: 'invalid-json', file: 'devices/bad.json', message: 'Unexpected token' }]}
              onClose={() => {
                showProblems = false;
                rerender();
              }}
            />
          )}
        </>
      );
    }

    const root = createRoot(container as unknown as Element);
    const rerender = () => {
      root.render(<Harness />);
    };
    unmountActiveRoot = async () => {
      act(() => {
        root.unmount();
      });
    };

    await act(async () => {
      rerender();
    });

    const pressEscape = () => doc.body.dispatch('keydown', { key: 'Escape', bubbles: true });
    const openMenus = () =>
      container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));
    const openDialogs = () =>
      container.queryAll((el) => el.getAttribute('role') === 'dialog' && isVisible(el));
    const openTooltips = () =>
      doc.body.queryAll((el) => el.getAttribute('role') === 'tooltip' && isVisible(el));

    // 1. In `Devices`, create a Server (which renders `About Repeatable` `InfoTip`), focus `InfoTip`, open `+ New` (`FloatingMenu`),
    //    and mount `FolderProblemsDialog`: Escape order is `FolderProblemsDialog` -> `FloatingMenu` -> `InfoTip`.
    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New device menu to create server',
      );
    });
    act(() => {
      const serverTpl = container.queryAll(
        (el) => el.classList.contains('menu-item') && el.textContent.includes('Server'),
      )[0];
      expect(serverTpl).toBeDefined();
      serverTpl!.click();
    });

    const infoTrigger = container.queryAll(
      (el) => el.getAttribute('role') === 'button' && el.getAttribute('aria-label') === 'About Repeatable',
    )[0];
    expect(infoTrigger).toBeDefined();
    act(() => {
      infoTrigger!.focus();
    });
    expect(openTooltips()).toHaveLength(1);

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New device menu',
      );
    });
    expect(openMenus()).toHaveLength(1);

    showProblems = true;
    act(() => {
      rerender();
    });
    expect(openDialogs()).toHaveLength(1);

    // 1st Escape: closes `FolderProblemsDialog`, keeps `FloatingMenu` and `InfoTip` open.
    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(openMenus()).toHaveLength(1);
    expect(openTooltips()).toHaveLength(1);

    // 2nd Escape: closes `FloatingMenu`, keeps `InfoTip` open.
    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(openTooltips()).toHaveLength(1);

    // 3rd Escape: dismisses `InfoTip` even while `infoTrigger` retains focus.
    act(() => {
      infoTrigger!.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(openTooltips()).toHaveLength(0);

    // 2. Switch to `DC Layout`, create a layout, open colo floor plan so `+ Add ▾` and `View ▾` are mounted, and maximize:
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New DC layout',
      );
    });
    // Click `C01` in sidebar tree to enter floor plan (`+ Add ▾` toolbar control).
    act(() => {
      const coloRow = container.queryAll(
        (el) => el.classList.contains('sidebar-item-name') && el.textContent.includes('C01'),
      )[0];
      expect(coloRow).toBeDefined();
      coloRow!.click();
    });

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize DC Layout');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    // Open `+ Add ▾` AND mount `SaveConflictDialog` simultaneously while maximized:
    // 1st Escape closes `SaveConflictDialog`, 2nd Escape closes `+ Add ▾`, `View ▾` + Escape closes `View ▾`, final Escape restores panels.
    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === '+ Add ▾', '+ Add menu');
    });
    showConflict = true;
    act(() => {
      rerender();
    });
    expect(openDialogs()).toHaveLength(1);
    expect(openMenus()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(openMenus()).toHaveLength(1);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim().startsWith('View '), 'View filter menu');
    });
    expect(openMenus()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
  });
});
