import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { planCable, usedConnectors } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { CableRun, RackDesign } from '../design/types';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { paint } from '../../theme/paint';

let unmountActiveRoot: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (unmountActiveRoot) {
    await unmountActiveRoot();
    unmountActiveRoot = null;
  }
  restoreFakeDomGlobals();
});

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Rack Designer Cabling view support for unbound (`Port: any`) and multi-cable (`Quantity > 1`) in-rack runs', () => {
  it('renders resolved `Port: any` cable lines, shades & highlights resolved connectors, shows hover status, and blocks Assign / Mark cross-rack on consumed ports in DesignerModule', async () => {
    const { doc, container } = installFakeDom();
    const win = doc.defaultView;
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { DesignerModule } = await import('../../features/designer/designer-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      await act(async () => {
        root.render(<DesignerModule />);
      });

      const getToolbarButtonByText = (text: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
        )[0]!;

      const baseLegRect = (placementId: string, portRef: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'rect' && el.getAttribute('data-k') === `${placementId}|${portRef}|`,
        )[0]!;

      const basePolylines = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));

      const highlightedPolylines = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('stroke-width') === '3.5');

      const focusVeils = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');

      const openCableCards = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'DETAILS' && el.open);

      const barText = (): string =>
        container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

      // 1. Create `New rack design` with `MGX Rack 48RU (PDU+SidePods)`
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });

      const templateSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.sidebar') !== null,
      )[0]!;
      const mgxOpt = templateSelect.options.find((o) => o.textContent.includes('MGX Rack 48RU (PDU+SidePods)'))!;
      expect(mgxOpt).toBeDefined();
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(templateSelect, mgxOpt.value);
        templateSelect.dispatch('change', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      // 2. Double-click `48-port Console Server` (`CS1`) and `0U 3-Phase PDU 34.6kW 415V 60A` (`PDU1`)
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('48-port Console Server'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('0U 3-Phase PDU 34.6kW 415V 60A'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });

      const design0 = useAppStore.getState().project.rackDesigns[0]!;
      const cs1 = design0.placements.find((p) => p.label === 'CS1')!;
      const pdu1 = design0.placements.find((p) => p.label === 'PDU1')!;
      expect(cs1).toBeDefined();
      expect(pdu1).toBeDefined();

      // 3. Open `Cables` tab, click `+ Cable`, pick `C13-C14 power cord`, and set `Quantity` to `2` (`PDU1 → CS1 · left · ×2`)
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'))[0]!
          .click();
      });
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === '+ Cable')[0]!
          .click();
      });

      const cableMediaSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.inspector') !== null && el.options.some((o) => o.value === 'power-c13-c14'),
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(cableMediaSelect, 'power-c13-c14');
        cableMediaSelect.dispatch('change', { bubbles: true });
      });

      const qtyInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.closest('.inspector') !== null && el.type === 'number' && !el.disabled,
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(qtyInput, '2');
        qtyInput.dispatch('input', { bubbles: true });
      });

      const wiredDesign = useAppStore.getState().project.rackDesigns[0]!;
      expect(wiredDesign.cables).toHaveLength(1);
      const run = wiredDesign.cables[0]!;
      expect(run.quantity).toBe(2);
      expect(run.from[0]?.portRef).toBe('');
      expect(run.to[0]?.portRef).toBe('');
      expect(container.textContent).toContain('PDU1 → CS1 · left · ×2');
      expect(container.textContent).not.toContain('problem');

      // 4. Switch to `Cabling` view while `PDU1 → CS1 · left · ×2` is selected in `designer.right.cables`
      act(() => getToolbarButtonByText('Cabling').click());

      expect(basePolylines()).toHaveLength(2);
      expect(basePolylines().map((p) => p.getAttribute('data-run'))).toEqual([run.id, run.id]);
      expect(basePolylines().map((p) => p.getAttribute('data-asm'))).toEqual([`${run.id}#1`, `${run.id}#2`]);
      // The two assemblies run in separate nested channel lanes (distinct x coordinate at vertex 2).
      const laneXs = basePolylines().map((p) => p.getAttribute('points')!.split(' ')[2]!.split(',')[0]!);
      expect(new Set(laneXs).size).toBe(2);

      // Focus veil, highlighted polylines, and cabled connector fills are active immediately.
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(2);
      expect(baseLegRect(cs1.id, 'psu/1').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(cs1.id, 'psu/2').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/1').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/2').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/3').getAttribute('fill')).toBe('none');

      // Hovering a consumed connector shows `· cabled`, and hovering each assembly polyline shows its resolved ports.
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('CS1 psu/1 · C14 · cabled');

      act(() => {
        basePolylines()[0]!.dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('PDU1 bank-a-c13/1 ↔ CS1 psu/1');

      act(() => {
        basePolylines()[1]!.dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('PDU1 bank-a-c13/2 ↔ CS1 psu/2');

      // Pressing Escape clears the highlight; clicking `CS1 psu/2` re-opens and highlights `PDU1 → CS1 · left · ×2`.
      act(() => {
        win.dispatch('keydown', { key: 'Escape' });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      act(() => {
        baseLegRect(cs1.id, 'psu/2').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(2);
      expect(openCableCards()).toHaveLength(1);
      expect(barText()).toContain('CS1 psu/2 is already connected');

      // 5. Clear, then click `PDU1 bank-a-c13/1` (or free `bank-a-c13/3`) and `CS1 psu/1` -> Assign is blocked (`already connected`), 0 problems!
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      act(() => {
        baseLegRect(pdu1.id, 'bank-a-c13/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });

      const assignBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.cabling-bar') !== null && el.textContent.trim().startsWith('Assign'),
      )[0]!;
      expect(assignBtn.disabled).toBe(true);
      expect(assignBtn.textContent.trim()).toBe('Assign');
      expect(barText()).toContain('PDU1 bank-a-c13/1 is already connected');

      // Even selecting a FREE PDU outlet (`bank-a-c13/3`) + consumed `CS1 psu/1` still blocks `Assign` (`CS1 psu/1 is already connected`).
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      act(() => {
        baseLegRect(pdu1.id, 'bank-a-c13/3').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(assignBtn.disabled).toBe(true);
      expect(barText()).toContain('CS1 psu/1 is already connected');
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
      expect(container.textContent).not.toContain('problem');

      // Attempting `Mark cross-rack` while consumed `CS1 psu/1` is selected is rejected with `has an in-rack cable`.
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Mark cross-rack')[0]!.click();
      });
      expect(barText()).toContain('psu/1 has an in-rack cable');
      expect(useAppStore.getState().project.rackDesigns[0]!.crossRack ?? []).toHaveLength(0);
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('expands `Port: any` conversion trunks, reversed breakouts, `Repeat > 1` stacks, cross-rack reservations, cable filters, and over-length / over-capacity diagnostics', () => {
    const conversion4x6: CableMedia = {
      ...newCable('conv-4xmpo12-6xmpo8-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF conversion trunk (48F)',
      type: 'fiber-sm',
      mapping: 'straight',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const breakout4x100: CableMedia = {
      ...newCable('brk-400g-4x100g-aec'),
      name: '400G QSFP-DD to 4x100G QSFP28 AEC',
      type: 'aec',
      speedGbps: 400,
      maxLengthM: 5,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 4, connector: 'QSFP28' },
      },
    };
    const baseTray = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const qsfp28Tray: DeviceDefinition = {
      ...baseTray,
      id: 'compute-tray-4x100g-qsfp28',
      name: '1RU Compute Tray (4x100G QSFP28)',
      repeatable: true,
      ports: [
        {
          id: 'nic',
          label: 'NIC',
          role: 'data',
          formFactor: 'QSFP28',
          count: 4,
          speedGbps: 100,
          lanes: 4,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, qsfp28Tray],
      cableMedia: [conversion4x6, breakout4x100],
    });

    // 1. `Port: any` conversion trunk (`quantity: 2`) with `SW1 osfp/1..2` marked cross-rack:
    //    skips `osfp/1..2`, wires `osfp/3..10` <-> `PP1 fc1/1..12` (2 assemblies × 8 fiber pairs = 16 polylines).
    let convDesign = newDesign('d-conv', 'Conversion Rack', 'network-42ru-600');
    convDesign.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
      },
    );
    convDesign = {
      ...convDesign,
      crossRack: toggleCrossRack(
        convDesign,
        [
          { placementId: 'sw1', portRef: 'osfp/1' },
          { placementId: 'sw1', portRef: 'osfp/2' },
        ],
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-conv-2',
          mediaId: conversion4x6.id,
          route: 'left',
          quantity: 2,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
        },
      ],
    };

    expect(designIssues(lib, convDesign).count).toBe(0);
    const convLayout = computeCablingLayout(lib, convDesign, ['front', 'rear']);
    expect(convLayout.lines).toHaveLength(16);
    expect(convLayout.lines.every((l) => l.runId === 'c-conv-2')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/1|1')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/2|1')).toBe(true);
    expect(convLayout.used.has('sw1|osfp/1|1')).toBe(false);
    expect(convLayout.used.has('sw1|osfp/2|1')).toBe(false);
    for (let i = 3; i <= 10; i++) {
      expect(convLayout.used.get(`sw1|osfp/${i}|1`)).toBe('c-conv-2');
    }
    for (let i = 1; i <= 12; i++) {
      expect(convLayout.used.get(`pp1|fc1/${i}|1`)).toBe('c-conv-2');
    }

    // Hiding the cable media via `ViewFilter` omits polylines while preserving cabled connector occupancy & fills.
    const filteredLayout = computeCablingLayout(lib, convDesign, ['front', 'rear'], {
      hiddenDevices: new Set(),
      hiddenCables: new Set([conversion4x6.id]),
    });
    expect(filteredLayout.lines).toHaveLength(0);
    expect(filteredLayout.used.get('sw1|osfp/3|1')).toBe('c-conv-2');
    const filteredMarkup = renderToStaticMarkup(
      <CablingView
        lib={lib}
        design={convDesign}
        editor={noopEditor}
        filter={{ hiddenDevices: new Set(), hiddenCables: new Set([conversion4x6.id]) }}
        onSelectCable={() => {}}
      />,
    );
    expect((filteredMarkup.match(/<polyline\b/g) ?? []).length).toBe(0);

    // 2. Reversed `1 -> 4` breakout (`from` = repeatable `Repeat = 2` `SRV1..2` QSFP28 stack, `to` = `SW1` 4x100G QSFP-DD, `quantity: 2`):
    //    expands to 8 fan-out lines across `srv1` (`nic/1..4`) and `srv1@2` (`nic/1..4`) -> `sw1` (`qsfpdd/1..2`), and rejects `planCable` on consumed ports.
    const brkDesign = newDesign('d-brk', 'Breakout Rack', 'network-48ru-600');
    brkDesign.placements.push(
      {
        ...newPlacement('srv1', qsfp28Tray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        repeat: 2,
      },
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        portSettings: {
          'qsfpdd/1': { mode: '4x100G', reach: 'AEC' },
          'qsfpdd/2': { mode: '4x100G', reach: 'AEC' },
          'qsfpdd/3': { mode: '4x100G', reach: 'AEC' },
        },
      },
    );
    const brkRun: CableRun = {
      id: 'c-brk',
      mediaId: breakout4x100.id,
      route: 'right',
      quantity: 2,
      from: [{ placementId: 'srv1', portRef: '' }],
      to: [{ placementId: 'sw1', portRef: '' }],
    };
    brkDesign.cables.push(brkRun);

    const brkLayout = computeCablingLayout(lib, brkDesign, ['front']);
    expect(brkLayout.lines).toHaveLength(8);
    expect(usedConnectors(brkDesign, lib).get('srv1|nic/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('srv1@2|nic/4|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/2|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).has('sw1|qsfpdd/3|')).toBe(false);

    const conflictPlan = planCable(
      lib,
      brkDesign,
      [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ placementId: 'srv1', portRef: `nic/${i}` })),
      breakout4x100.id,
      'left',
    );
    expect(conflictPlan.error).toBe('qsfpdd/1 is already connected');
    expect(toggleCrossRack(brkDesign, [{ placementId: 'srv1@2', portRef: 'nic/2' }], lib).error).toBe(
      'nic/2 has an in-rack cable',
    );
    // Free `sw1|qsfpdd/3` can still be marked cross-rack without disturbing `c-brk`.
    expect(toggleCrossRack(brkDesign, [{ placementId: 'sw1', portRef: 'qsfpdd/3' }], lib).error).toBeUndefined();

    // 3. Over-length `Port: any` run still draws resolved lines and colors them in `paint.danger`;
    //    over-capacity `Port: any` run (`quantity: 10` > 8 NIC ports) draws 0 phantom lines.
    const overLenDesign: RackDesign = {
      ...brkDesign,
      cables: [{ ...brkRun, lengthM: 8 }],
    };
    const overLenLayout = computeCablingLayout(lib, overLenDesign, ['front']);
    expect(overLenLayout.lines).toHaveLength(8);
    expect(overLenLayout.runColor.get('c-brk')).toBe(paint.danger);

    const overCapDesign: RackDesign = {
      ...brkDesign,
      cables: [{ ...brkRun, quantity: 10 }],
    };
    const overCapLayout = computeCablingLayout(lib, overCapDesign, ['front']);
    expect(overCapLayout.lines).toHaveLength(0);
    expect(overCapLayout.used.size).toBe(0);
  });
});
