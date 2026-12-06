import { act, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { normalizeDeviceForCategory } from '../../domain/device/categories';
import { normalizePortGroup, passThroughTwin, withPassThrough } from '../../domain/device/ports';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { DeviceDefinition } from '../../domain/device/types';
import { validateDevice } from '../../domain/device/validate';
import { resolvePlacedPort } from '../../domain/design/optics';
import { isMultiFiber } from '../../domain/optics/connectors';
import { FORM_FACTORS } from '../../domain/ports/form-factors';
import { portLegs } from '../../domain/ports/legs';
import { parseOpenedFile, serializeDevice } from '../../domain/project/serializer';
import { library, project, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import {
  click,
  clickButton,
  findByLabel,
  render,
  renderModule,
  setCheckbox,
  setInputValue,
  setSelectValue,
  typeText,
} from '../../test/ui';
import { CablingView } from '../designer/cabling-view';
import type { DesignEditor } from '../designer/use-design-editor';
import { DevicesModule } from './devices-module';
import { RackDeviceDrawing } from './drawing/rack-device-drawing';
import {
  PortGroupsEditor,
  parseCommaStrings,
  parseNonNegativeInts,
  parsePositiveInts,
} from './port-groups-editor';

describe('PortGroupsEditor comma-separated fields', () => {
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

    const { container } = await render(<Harness />);

    const reachesInput = findByLabel(container, 'Supported reaches', 'input')!;
    expect(reachesInput).toBeDefined();
    typeText(reachesInput, 'DR8, 2xDR4 LPO');
    expect(reachesInput.value).toBe('DR8, 2xDR4 LPO');
    act(() => reachesInput.blur());
    expect(latest.ports[0]!.reaches).toEqual(['DR8', '2xDR4 LPO']);

    const portNumsInput = findByLabel(container, 'Port numbers in fill order', 'input')!;
    typeText(portNumsInput, '1, 2, 3');
    expect(portNumsInput.value).toBe('1, 2, 3');
    expect(latest.ports[0]!.portNumbers).toEqual([1, 2, 3]);

    const holesInput = findByLabel(container, 'Empty cells', 'input')!;
    typeText(holesInput, '2, ');
    expect(holesInput.value).toBe('2, ');
    expect(latest.ports[0]!.holes).toEqual([2]);

    act(() => {
      holesInput.dispatch('blur', { bubbles: false });
      holesInput.dispatch('focusout', { bubbles: true });
    });
    expect(holesInput.value).toBe('2');

    typeText(holesInput, '0, 2');
    expect(holesInput.value).toBe('0, 2');
    expect(latest.ports[0]!.holes).toEqual([0, 2]);

    setInputValue(holesInput, '');
    expect(holesInput.value).toBe('');
    expect(latest.ports[0]!.holes).toBeUndefined();

    act(() => {
      switchDevice(swInit);
    });
    const breakoutInput = findByLabel(container, 'Breakout modes', 'input')!;
    typeText(breakoutInput, '2x400G, 4x200G');
    expect(breakoutInput.value).toBe('2x400G, 4x200G');
    act(() => breakoutInput.blur());
    expect(latest.ports[0]!.breakoutModes).toEqual(['2x400G', '4x200G']);
  });

  it('supports passive fiber Optical engine = None, clears hidden breakoutModes, allows clearing Other face group id, and prevents duplicate React keys', async () => {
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

    const view = await render(<Harness />);
    const { container } = view;

    const detailsCards = () => container.querySelectorAll('details');
    expect(findByLabel(detailsCards()[0]!, 'Optical engine', 'select')!.value).toBe('');
    expect(latest.ports[0]!.opticalEngine).toBeUndefined();

    const blankSwitch: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('custom-sw'),
      ports: [],
    };
    act(() => {
      switchDevice(blankSwitch);
    });
    clickButton(container, '+ Group');
    clickButton(container, '+ Group');
    expect(latest.ports.map((p) => p.id)).toEqual(['ports', 'ports-2']);
    expect(latest.ports[0]!.breakoutModes).toEqual(['4x25G']);

    setSelectValue(findByLabel(detailsCards()[0]!, 'Form factor', 'select')!, 'LC');
    expect(latest.ports[0]!.opticalEngine).toBeUndefined();
    expect(latest.ports[0]!.breakoutModes).toEqual([]);
    const summary0 = detailsCards()[0]!.querySelector('summary')!.textContent;
    expect(summary0).toContain('32x LC 100G');
    expect(summary0).not.toContain('CPO');

    setSelectValue(findByLabel(detailsCards()[0]!, 'Optical engine', 'select')!, 'cpo');
    expect(latest.ports[0]!.opticalEngine).toBe('cpo');
    const cpoReachesInput = findByLabel(detailsCards()[0]!, 'Supported reaches', 'input')!;
    typeText(cpoReachesInput, 'DR4');
    act(() => cpoReachesInput.blur());
    expect(latest.ports[0]!.reaches).toEqual(['DR4']);
    setSelectValue(findByLabel(detailsCards()[0]!, 'Optical engine', 'select')!, '');
    expect(latest.ports[0]!.opticalEngine).toBeUndefined();
    expect(latest.ports[0]!.reaches).toBeUndefined();

    expect(latest.ports[1]!.breakoutModes).toEqual(['4x25G']);
    setSelectValue(findByLabel(detailsCards()[1]!, 'Role', 'select')!, 'mgmt');
    setSelectValue(findByLabel(detailsCards()[1]!, 'Form factor', 'select')!, 'RJ45');
    const speedInput1 = findByLabel(detailsCards()[1]!, 'Speed G', 'input')!;
    setInputValue(speedInput1, '1');
    act(() => speedInput1.blur());
    expect(latest.ports[1]!.breakoutModes).toEqual([]);
    expect(findByLabel(detailsCards()[0]!, 'Takes cable', 'select')).toBeUndefined();
    expect(validateDevice(latest)).toEqual([]);

    const enablePassThrough = (card: FakeElement) => {
      const cb = card.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
      setCheckbox(cb, true);
    };
    enablePassThrough(detailsCards()[0]!);
    enablePassThrough(detailsCards()[1]!);

    const rearInput0 = findByLabel(detailsCards()[0]!, 'Other face group id', 'input')!;
    expect(rearInput0.value).toBe('ports-r');
    typeText(rearInput0, 'rear');
    act(() => rearInput0.blur());
    expect(rearInput0.value).toBe('rear');
    expect(latest.ports[0]!.passThrough?.rearId).toBe('rear');

    const rearInput1 = findByLabel(detailsCards()[1]!, 'Other face group id', 'input')!;
    typeText(rearInput1, 'rear');
    act(() => rearInput1.blur());
    expect(rearInput1.value).toBe('rear');
    expect(latest.ports[1]!.passThrough?.rearId).toBe('rear');
    expect(validateDevice(latest)).toContain('PORTS-2: other-face id "rear" is already used');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const frame = rackFrame({ id: 'frame-1' });
      const placement = {
        id: 'p1',
        label: 'PP1',
        deviceId: latest.id,
        mount: { kind: 'rack' as const, position: 1, face: 'front' as const },
        portSettings: {},
        groupSettings: {},
      };
      const design = rackDesign({
        id: 'rack-1',
        name: 'Rack 1',
        abbr: 'R1',
        templateId: frame.id,
        placements: [placement],
      });
      const lib = library({ devices: [latest], racks: [frame], rackDesigns: [design] });
      const expanded = withPassThrough(latest);
      const ctx = {
        lib,
        selectedPorts: new Set<string>(),
        resolve: (ref: string) => resolvePlacedPort(lib, expanded, placement, ref),
      };
      view.rerender(
        <div>
          <svg>
            <RackDeviceDrawing device={expanded} ctx={ctx} />
          </svg>
          <CablingView
            lib={lib}
            design={design}
            editor={{ update: () => {} } as unknown as DesignEditor}
            onSelectCable={() => {}}
          />
        </div>,
      );
      const dupKeyErrors = errSpy.mock.calls.filter((args) =>
        args.some((a) => String(a).includes('same key')),
      );
      expect(dupKeyErrors).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('validates every DeviceTemplate cleanly without requiring or persisting cableGender on genderless fiber connectors', () => {
    for (const tpl of DEVICE_TEMPLATES) {
      const built = tpl.build(`tpl-${tpl.id}`);
      expect(validateDevice(built), `template ${tpl.id}`).toEqual([]);
      expect(normalizeDeviceForCategory(built), `template ${tpl.id} normalized`).toBe(built);
    }

    const ocsTpl = DEVICE_TEMPLATES.find((t) => t.id === 'ocs')!;
    const ocs = ocsTpl.build('new-ocs');
    expect(ocs.ports[0]?.formFactor).toBe('LC');
    expect('cableGender' in ocs.ports[0]!).toBe(false);
    expect(validateDevice(ocs)).toEqual([]);
  });

  it('shows and persists cableGender and rearCableGender only on multi-fiber connectors (MPO/MTP/MMC) and strips them on genderless fiber connectors (LC, LC duplex, MDC, SC, FC, ST, CS, SN)', async () => {
    const genderlessFiberIds = ['LC', 'LC duplex', 'MDC', 'SC', 'FC', 'ST', 'CS', 'SN'];
    const multiFiberIds = FORM_FACTORS.filter((f) => f.kind === 'fiber' && isMultiFiber(f.id)).map((f) => f.id);
    expect(genderlessFiberIds).toEqual(
      FORM_FACTORS.filter((f) => f.kind === 'fiber' && !isMultiFiber(f.id)).map((f) => f.id),
    );
    expect(multiFiberIds).toEqual([
      'MPO', 'MPO-8', 'MPO-12', 'MPO-16', 'MPO-24',
      'MTP', 'MTP-8', 'MTP-12', 'MTP-16', 'MTP-24',
      'MMC', 'MMC-16',
    ]);

    const ocsInit = DEVICE_TEMPLATES.find((t) => t.id === 'ocs')!.build('new-ocs');
    let latest: DeviceDefinition = ocsInit;

    function Harness() {
      const [dev, setDev] = useState<DeviceDefinition>(ocsInit);
      latest = dev;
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

    const { container } = await render(<Harness />);
    const card0 = () => container.querySelectorAll('details')[0]!;
    const hasFieldLabel = (scope: FakeElement, exact: string): boolean =>
      scope.queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          el.querySelector('.field-label')?.textContent.trim() === exact,
      ).length > 0;
    const selectByExact = (scope: FakeElement, exact: string): FakeElement => {
      const sel = findByLabel(scope, exact, 'select', { exact: true });
      expect(sel, `expected select label "${exact}"`).toBeDefined();
      return sel!;
    };

    const passThroughCheckbox = card0().queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
    setCheckbox(passThroughCheckbox, true);

    for (const ff of genderlessFiberIds) {
      setSelectValue(selectByExact(card0(), 'Form factor'), ff);
      expect(validateDevice(latest), `validate ${ff}`).toEqual([]);
      expect(hasFieldLabel(card0(), 'Takes cable connector'), `${ff} Takes cable connector`).toBe(false);
      expect(hasFieldLabel(card0(), 'Other face takes'), `${ff} Other face takes`).toBe(false);
      expect(hasFieldLabel(card0(), 'Other face group id'), `${ff} Other face group id`).toBe(true);
      expect(hasFieldLabel(card0(), 'Connectors per port'), `${ff} Connectors per port`).toBe(true);
      expect(hasFieldLabel(card0(), 'Optical engine'), `${ff} Optical engine`).toBe(true);
      expect('cableGender' in latest.ports[0]!, `${ff} cableGender key`).toBe(false);
      expect('rearCableGender' in latest.ports[0]!.passThrough!, `${ff} rearCableGender key`).toBe(false);
    }

    for (const ff of multiFiberIds) {
      setSelectValue(selectByExact(card0(), 'Form factor'), ff);
      expect(hasFieldLabel(card0(), 'Takes cable connector'), `${ff} Takes cable connector`).toBe(true);
      expect(hasFieldLabel(card0(), 'Other face takes'), `${ff} Other face takes`).toBe(true);
      expect(validateDevice(latest), `unset gender on ${ff}`).toEqual([
        `LC: set which ${ff} cable gender it takes (male / female)`,
      ]);

      setSelectValue(selectByExact(card0(), 'Takes cable connector'), 'male');
      setSelectValue(selectByExact(card0(), 'Other face takes'), 'female');
      expect(validateDevice(latest), `set gender on ${ff}`).toEqual([]);
      expect(latest.ports[0]!.cableGender).toBe('male');
      expect(latest.ports[0]!.passThrough?.rearCableGender).toBe('female');
      const twin = passThroughTwin(latest.ports[0]!)!;
      expect(twin.cableGender).toBe('female');

      const targetGenderless = genderlessFiberIds[multiFiberIds.indexOf(ff) % genderlessFiberIds.length]!;
      setSelectValue(selectByExact(card0(), 'Form factor'), targetGenderless);
      expect(validateDevice(latest)).toEqual([]);
      expect('cableGender' in latest.ports[0]!).toBe(false);
      expect('rearCableGender' in latest.ports[0]!.passThrough!).toBe(false);
      const genderlessTwin = passThroughTwin(latest.ports[0]!)!;
      expect('cableGender' in genderlessTwin).toBe(false);
      const serialized = serializeDevice(latest);
      expect(serialized).not.toContain('cableGender');
      expect(serialized).not.toContain('rearCableGender');
    }

    const migrated = parseOpenedFile(
      JSON.stringify({
        schema: 'dc-lab/device@1',
        id: 'legacy-ocs',
        name: 'Legacy OCS',
        category: 'ocs',
        height: { units: 2, system: 'RU' },
        depthMm: 600,
        weightKg: 10,
        power: { typicalW: 100, maxW: 150 },
        ports: [
          {
            id: 'lc',
            label: 'LC',
            role: 'data',
            formFactor: 'LC',
            cableGender: 'male',
            count: 32,
            speedGbps: 0,
            lanes: 2,
            face: 'front',
            rows: 2,
            breakoutModes: [],
            passThrough: { rearId: 'lc-r', rearLabel: 'LC Rear', rearCableGender: 'female' },
          },
          {
            id: 'mtp',
            label: 'MTP-12',
            role: 'data',
            formFactor: 'MTP-12',
            cableGender: 'female',
            count: 12,
            speedGbps: 0,
            lanes: 12,
            face: 'front',
            rows: 1,
            breakoutModes: [],
            passThrough: { rearId: 'mtp-r', rearCableGender: 'male' },
          },
        ],
        breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
        defaultProfileId: 'default',
      }),
    );
    const loadedDev = migrated.project.devices[0]!;
    expect(validateDevice(loadedDev)).toEqual([]);
    expect('cableGender' in loadedDev.ports[0]!).toBe(false);
    expect(loadedDev.ports[0]!.passThrough).toEqual({ rearId: 'lc-r', rearLabel: 'LC Rear' });
    expect('rearCableGender' in loadedDev.ports[0]!.passThrough!).toBe(false);
    expect(loadedDev.ports[1]!.cableGender).toBe('female');
    expect(loadedDev.ports[1]!.passThrough?.rearCableGender).toBe('male');

    const unnormalizedStaleLc = { ...loadedDev.ports[0]!, cableGender: 'male' as const };
    expect(portLegs(unnormalizedStaleLc, undefined)[0]?.cableGender).toBeUndefined();
    expect('cableGender' in normalizePortGroup(unnormalizedStaleLc)).toBe(false);
  });

  it('creates Optical circuit switch from + New in devices.left.header with zero validation warnings and no gender dropdowns', async () => {
    const view = await renderModule(<DevicesModule />, {
      project: project(),
      tab: 'devices',
    });
    const { container } = view;

    clickButton(container.querySelector('.sidebar-head')!, '+ New');
    const ocsItem = container.queryAll(
      (el) => el.classList.contains('menu-item') && el.textContent.includes('Optical circuit switch'),
    )[0]!;
    expect(ocsItem).toBeDefined();
    click(ocsItem);

    const created = view.getState().project.devices[0]!;
    expect(created.name).toBe('New OCS');
    expect(created.ports[0]?.formFactor).toBe('LC');
    expect('cableGender' in created.ports[0]!).toBe(false);
    expect(validateDevice(created)).toEqual([]);

    expect(container.textContent).not.toContain('cable gender it takes');
    expect(container.querySelectorAll('.warnings')).toEqual([]);
    expect(container.textContent).not.toContain('Takes cable connector');
    expect(container.textContent).not.toContain('Other face takes');

    const card0 = () => container.querySelectorAll('details')[0]!;
    setSelectValue(findByLabel(card0(), 'Form factor', 'select', { exact: true })!, 'MTP-12');
    expect(container.querySelectorAll('.warnings').map((el) => el.textContent)).toEqual([
      'LC: set which MTP-12 cable gender it takes (male / female)',
    ]);
    setSelectValue(findByLabel(card0(), 'Takes cable connector', 'select', { exact: true })!, 'male');
    expect(container.querySelectorAll('.warnings')).toEqual([]);
  });
});
