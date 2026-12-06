import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../app/app';
import { FolderProblemsDialog, SaveConflictDialog } from '../app/project-folder-dialogs';
import { useMaximize } from '../state/maximize';
import { device, portGroup, project } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { cleanup, renderModule, setInputValue } from '../test/ui';

afterEach(() => {
  cleanup();
  useMaximize.getState().setMaximized(false);
});

function isVisible(el: FakeElement): boolean {
  for (let cur: FakeElement | null = el; cur; cur = cur.parentElement) {
    if (cur.hidden || cur.hasAttribute('hidden')) return false;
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

const testSwitch = device({
  id: 'sw-osfp',
  name: 'OSFP 800G Switch',
  category: 'switch',
  psus: { count: 2, inlet: 'C20', ratedW: 1500 },
  ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
});

const testPdu = device({
  id: 'pdu-0u',
  name: '0U 3-Phase PDU',
  category: 'pdu',
  height: { units: 0, system: 'RU' },
  ports: [
    portGroup({
      id: 'bank-a-c19',
      label: 'Bank A C19',
      role: 'outlet',
      formFactor: 'C19',
      count: 4,
      bank: 'A',
      phase: 'L1',
      breakerA: 20,
    }),
  ],
});

describe('Escape UI layer stack precedence across dialogs, dropdown menus, tooltips, maximize, and selections', () => {
  it('closes Generate DC Layout and toolbar/topbar menus on first Escape without clearing Topo Builder group/link selection or maximized state', async () => {
    const view = await renderModule(<App />, { project: project({ devices: [testSwitch, testPdu] }), tab: 'devices' });
    const { doc, container } = view;
    doc.defaultView.innerWidth = 1440;
    doc.defaultView.innerHeight = 900;

    const pressEscape = (target: FakeElement = doc.body) =>
      target.dispatch('keydown', { key: 'Escape', bubbles: true });
    const inspText = () => container.queryAll((el) => el.classList.contains('topo-insp'))[0]?.textContent ?? '';
    const openDialogs = () => container.queryAll((el) => el.getAttribute('role') === 'dialog' && isVisible(el));
    const openMenus = () => container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));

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

    act(() => {
      const serverHeading = container.queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('server · '))[0];
      expect(serverHeading).toBeDefined();
      serverHeading!.click();
    });
    expect(inspText()).toContain('Device set group');
    expect(inspText()).not.toContain('DC spec');

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    });
    expect(openDialogs()).toHaveLength(1);
    expect(openDialogs()[0]!.textContent).toContain('Generate DC Layout');

    act(() => {
      expect(pressEscape().defaultPrevented).toBe(true);
    });
    expect(openDialogs()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout again');
    });
    const layoutNameInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Layout name',
    )[0]!;
    act(() => {
      layoutNameInput.focus();
      expect(pressEscape(layoutNameInput).defaultPrevented).toBe(true);
    });
    expect(openDialogs()).toHaveLength(0);
    expect(inspText()).toContain('Device set group');

    for (const [pred, label] of [
      [(el: FakeElement) => el.textContent.trim() === 'Groups ▾', 'Groups menu'],
      [(el: FakeElement) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === '+ New', '+ New menu'],
      [(el: FakeElement) => el.getAttribute('aria-label') === 'Open menu', 'TopBar Open menu'],
    ] as const) {
      act(() => {
        clickVisibleButton(container, pred, label);
      });
      expect(openMenus()).toHaveLength(1);
      act(() => {
        pressEscape();
      });
      expect(openMenus()).toHaveLength(0);
      expect(inspText()).toContain('Device set group');
    }

    const roleInput = container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Role')[0]!;
    expect(roleInput.value).toBe('server');
    act(() => {
      roleInput.focus();
    });
    setInputValue(roleInput, 'edited-role');
    act(() => {
      expect(pressEscape(roleInput).defaultPrevented).toBe(false);
    });
    expect(roleInput.value).toBe('server');
    expect(inspText()).toContain('Device set group');

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize topo');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Groups ▾', 'Groups menu while maximized');
    });
    expect(openMenus()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(inspText()).toContain('Device set group');

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout while maximized');
    });
    expect(openDialogs()).toHaveLength(1);
    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(inspText()).toContain('Device set group');

    act(() => {
      pressEscape();
    });
    expect(inspText()).toContain('DC spec');

    const linkHitPath = container.queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent')[0]!;
    act(() => {
      linkHitPath.click();
    });
    expect(inspText()).toContain('Link');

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
    const view = await renderModule(<App />, { project: project({ devices: [testSwitch, testPdu] }), tab: 'devices' });
    const { doc, container, getState } = view;
    doc.defaultView.innerWidth = 1440;
    doc.defaultView.innerHeight = 900;

    const pressEscape = () => doc.body.dispatch('keydown', { key: 'Escape', bubbles: true });
    const openMenus = () => container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));
    const cablingBarText = () => container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';
    const assignBtnText = () =>
      container
        .queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.cabling-bar') !== null && el.textContent.trim().startsWith('Assign'),
        )[0]
        ?.textContent.trim() ?? '';
    const focusVeils = () =>
      container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');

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
      const row = container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(deviceName))[0];
      expect(row, `Expected palette item: ${deviceName}`).toBeDefined();
      row!.dispatch('dblclick', { bubbles: true });
    };
    act(() => {
      addFromPalette(testSwitch.name);
    });
    act(() => {
      addFromPalette(testPdu.name);
    });

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling',
        'Cabling view',
      );
    });

    const placements = getState().project.rackDesigns[0]!.placements;
    const sw1 = placements.find((p) => p.label === 'SW1')!;
    const pdu1 = placements.find((p) => p.label === 'PDU1')!;

    const clickPort = (placementId: string, portPrefix: string) => {
      const rect = container.queryAll(
        (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${placementId}|${portPrefix}`),
      )[0];
      expect(rect, `Expected port rect ${placementId}|${portPrefix}`).toBeDefined();
      rect!.dispatch('pointerdown', { bubbles: true, button: 0 });
      doc.defaultView.dispatch('pointerup', { bubbles: true });
    };

    act(() => {
      clickPort(pdu1.id, 'bank-a-c19/1|');
    });
    act(() => {
      clickPort(sw1.id, 'psu/1|');
    });
    expect(cablingBarText()).toContain('A 1 · B 1');
    expect(assignBtnText()).toBe('Assign 1 cable');

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize Cabling');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    for (const prefix of ['Devices ', 'Views ']) {
      act(() => {
        clickVisibleButton(container, (el) => el.textContent.trim().startsWith(prefix), `${prefix} menu`);
      });
      expect(openMenus()).toHaveLength(1);
      act(() => {
        pressEscape();
      });
      expect(openMenus()).toHaveLength(0);
      expect(useMaximize.getState().maximized).toBe(true);
      expect(cablingBarText()).toContain('A 1 · B 1');
    }

    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(cablingBarText()).toContain('A 1 · B 1');

    act(() => {
      pressEscape();
    });
    expect(cablingBarText()).toContain('A 0 · B 0');
    expect(assignBtnText()).toBe('Assign');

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

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(focusVeils()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(focusVeils()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(focusVeils()).toHaveLength(0);
  });

  it('keeps DC Layout maximized when closing + Add ▾ or View ▾ with Escape, and orders modal dialogs above FloatingMenu and InfoTip', async () => {
    let showConflict = false;
    let showProblems = false;

    const makeHarness = () => (
      <>
        <App />
        {showConflict && (
          <SaveConflictDialog
            folderName="dc-campus"
            files={['layouts/default.json']}
            onReload={() => {}}
            onOverwrite={() => {}}
            onCancel={() => {
              showConflict = false;
              view.rerender(makeHarness());
            }}
          />
        )}
        {showProblems && (
          <FolderProblemsDialog
            folderName="dc-campus"
            problems={[{ kind: 'invalid-json', file: 'devices/bad.json', message: 'Unexpected token' }]}
            onClose={() => {
              showProblems = false;
              view.rerender(makeHarness());
            }}
          />
        )}
      </>
    );

    const view = await renderModule(makeHarness(), {
      project: project({ devices: [testSwitch, testPdu] }),
      tab: 'devices',
    });
    const { doc, container } = view;
    doc.defaultView.innerWidth = 1440;
    doc.defaultView.innerHeight = 900;

    const pressEscape = () => doc.body.dispatch('keydown', { key: 'Escape', bubbles: true });
    const openMenus = () => container.queryAll((el) => el.getAttribute('role') === 'menu' && isVisible(el));
    const openDialogs = () => container.queryAll((el) => el.getAttribute('role') === 'dialog' && isVisible(el));
    const openTooltips = () => doc.body.queryAll((el) => el.getAttribute('role') === 'tooltip' && isVisible(el));

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New device menu',
      );
    });
    act(() => {
      container.queryAll((el) => el.classList.contains('menu-item') && el.textContent.includes('Server'))[0]!.click();
    });

    const infoTrigger = container.queryAll(
      (el) => el.getAttribute('role') === 'button' && el.getAttribute('aria-label') === 'About Repeatable',
    )[0]!;
    act(() => {
      infoTrigger.focus();
    });
    expect(openTooltips()).toHaveLength(1);

    act(() => {
      clickVisibleButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New device menu again',
      );
    });
    expect(openMenus()).toHaveLength(1);

    showProblems = true;
    view.rerender(makeHarness());
    expect(openDialogs()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openDialogs()).toHaveLength(0);
    expect(openMenus()).toHaveLength(1);
    expect(openTooltips()).toHaveLength(1);

    act(() => {
      pressEscape();
    });
    expect(openMenus()).toHaveLength(0);
    expect(openTooltips()).toHaveLength(1);

    act(() => {
      infoTrigger.dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(openTooltips()).toHaveLength(0);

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
    act(() => {
      container.queryAll((el) => el.classList.contains('sidebar-item-name') && el.textContent.includes('C01'))[0]!.click();
    });

    act(() => {
      clickVisibleButton(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize DC Layout');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisibleButton(container, (el) => el.textContent.trim() === '+ Add ▾', '+ Add menu');
    });
    showConflict = true;
    view.rerender(makeHarness());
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
