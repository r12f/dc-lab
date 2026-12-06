import { describe, expect, it } from 'vitest';
import { DEVICE_CATEGORIES, normalizeDeviceForCategory } from '../domain/device/categories';
import { faceRows, normalizePortGroup, portName, powerInletGroup, withPassThrough } from '../domain/device/ports';
import { PORT_ROLES } from '../domain/device/roles';
import { validateDevice } from '../domain/device/validate';
import { isBusbarFedDevice } from '../domain/design/metrics';
import { newSideElement } from '../domain/rack/side-elements';
import { normalizeRack } from '../domain/rack/types';
import { device, library, portGroup, project, rackDesign, rackFrame } from './builders';

describe('test builders', () => {
  it('builds a valid normalized device for every category', () => {
    for (const category of DEVICE_CATEGORIES) {
      const d = device({ id: `dev-${category}`, category });
      expect(normalizeDeviceForCategory(d), category).toBe(d);
      expect(validateDevice(d), category).toEqual([]);
      expect(d.category).toBe(category);
    }
  });

  it('supports PSU inlets (C14, C20, Busbar, DC) and PSU layout (split, row)', () => {
    const c14 = device({ psus: { inlet: 'C14', layout: 'split' } });
    expect(powerInletGroup(c14)?.formFactor).toBe('C14');
    expect(isBusbarFedDevice(c14)).toBe(false);

    const c20 = device({ psus: { inlet: 'C20', count: 4, ratedW: 2000 } });
    expect(powerInletGroup(c20)?.formFactor).toBe('C20');
    expect(powerInletGroup(c20)?.count).toBe(4);

    const busbar = device({ psus: { inlet: 'Busbar', layout: 'row' } });
    expect(powerInletGroup(busbar)).toBeUndefined();
    expect(isBusbarFedDevice(busbar)).toBe(true);
    expect(busbar.psus?.layout).toBe('row');

    const dc = device({ psus: { inlet: 'DC', count: 2, ratedW: 1200 } });
    expect(powerInletGroup(dc)?.formFactor).toBe('DC');
    expect(validateDevice(dc)).toEqual([]);

    const noPsu = device({ psus: undefined });
    expect(noPsu.psus).toBeUndefined();
    expect(isBusbarFedDevice(noPsu)).toBe(true);
  });

  it('supports PDU phases (1 and 3), 0U side mount, and outlet banks', () => {
    const pdu1p = device({
      category: 'pdu',
      height: { units: 1, system: 'RU' },
      pdu: { phases: 1, voltageV: 230, inputCurrentA: 32 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', bank: 'A', phase: 'L1', breakerA: 16 })],
    });
    expect(pdu1p.pdu?.phases).toBe(1);
    expect(pdu1p.ports[0]?.bank).toBe('A');
    expect(pdu1p.ports[0]?.phase).toBe('L1');
    expect(pdu1p.ports[0]?.breakerA).toBe(16);
    expect(validateDevice(pdu1p)).toEqual([]);

    const pdu0u = device({
      category: 'pdu',
      height: { units: 0, system: 'RU' },
      pdu: { phases: 3 },
      ports: [
        portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', bank: 'A', phase: 'L1', breakerA: 20 }),
        portGroup({ id: 'bank-b', role: 'outlet', formFactor: 'C19', bank: 'B', phase: 'L2', breakerA: 20 }),
      ],
    });
    expect(pdu0u.height).toEqual({ units: 0, system: 'RU' });
    expect(pdu0u.pdu?.phases).toBe(3);
    expect(validateDevice(pdu0u)).toEqual([]);
  });

  it('supports cooling, full-rack height, and OU vs RU heights', () => {
    const cdu = device({
      category: 'cdu',
      height: { units: 42, system: 'RU' },
      cooling: { capacityKw: 1200, pumpW: 4500 },
    });
    expect(cdu.height).toEqual({ units: 42, system: 'RU' });
    expect(cdu.cooling).toEqual({ capacityKw: 1200, pumpW: 4500 });
    expect(validateDevice(cdu)).toEqual([]);

    const ouTray = device({
      category: 'server',
      height: { units: 2, system: 'OU' },
    });
    expect(ouTray.height).toEqual({ units: 2, system: 'OU' });
    expect(validateDevice(ouTray)).toEqual([]);
  });

  it('supports every port role, data port form factors, rear face, pass-through, and sub-ports', () => {
    for (const role of PORT_ROLES) {
      const g = portGroup({ id: `g-${role}`, role });
      expect(normalizePortGroup(g), role).toBe(g);
      expect(g.role).toBe(role);
    }

    for (const ff of ['OSFP', 'OSFP-XD', 'QSFP-DD', 'QSFP28', 'SFP28', 'LC', 'MPO-12', 'MPO-16', 'MMC-16', 'RJ45']) {
      const d = device({ ports: [portGroup({ formFactor: ff })] });
      expect(validateDevice(d), ff).toEqual([]);
    }

    const panel = device({
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'front-mpo',
          label: 'MPO',
          formFactor: 'MPO-12',
          count: 8,
          subPorts: 4,
          cableGender: 'male',
          passThrough: { rearId: 'rear-mpo', rearLabel: 'MPO Rear', rearCableGender: 'female' },
        }),
        portGroup({
          id: 'rear-mgmt',
          role: 'mgmt',
          face: 'rear',
        }),
      ],
    });
    expect(validateDevice(panel)).toEqual([]);
    expect(portName(panel.ports[0]!, 1)).toBe('1A');
    expect(portName(panel.ports[0]!, 5)).toBe('2A');
    const expanded = withPassThrough(panel);
    const twin = expanded.ports.find((p) => p.id === 'rear-mpo');
    expect(twin?.face).toBe('rear');
    expect(twin?.cableGender).toBe('female');
    expect(panel.ports[1]?.face).toBe('rear');
  });

  it('supports CPO/NPO optical engines, multi-connector ports, heat sinks, breakout modes/profiles, custom numbering, and multi-row faces', () => {
    const cpo = device({
      ports: [
        portGroup({
          id: 'cpo',
          formFactor: 'MMC-16',
          opticalEngine: 'cpo',
          reaches: ['DR8', '2xDR4'],
          breakoutModes: ['2x400G', '8x100G'],
          connectorsPerPort: 2,
          connectorLayout: 'stacked-top-down',
        }),
        portGroup({
          id: 'npo',
          formFactor: 'MMC',
          opticalEngine: 'npo',
          reaches: ['FR4'],
          connectorsPerPort: 2,
          connectorLayout: 'side-by-side',
        }),
      ],
    });
    expect(validateDevice(cpo)).toEqual([]);
    expect(cpo.ports[0]?.opticalEngine).toBe('cpo');
    expect(cpo.ports[0]?.connectorsPerPort).toBe(2);
    expect(cpo.ports[0]?.connectorLayout).toBe('stacked-top-down');
    expect(cpo.ports[1]?.opticalEngine).toBe('npo');

    const pluggable = device({
      ports: [
        portGroup({
          id: 'top-row',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          speedGbps: 800,
          lanes: 8,
          count: 4,
          rows: 2,
          faceRow: 0,
          firstNumber: 1,
          portNumbers: [1, 2, 4, 3],
          holes: [0],
          fill: 'row-major',
          bottomUp: true,
          rightToLeft: true,
          breakoutModes: ['2x400G', '4x200G'],
        }),
        portGroup({
          id: 'bottom-row',
          formFactor: 'OSFP',
          heatSink: 'RHS',
          speedGbps: 800,
          lanes: 8,
          count: 4,
          rows: 2,
          faceRow: 1,
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'split', name: '2x400G', groupDefaults: { 'top-row': { mode: '2x400G' } }, overrides: {} },
      ],
      defaultProfileId: 'split',
    });
    expect(validateDevice(pluggable)).toEqual([]);
    expect(pluggable.ports[0]?.heatSink).toBe('IHS');
    expect(pluggable.ports[1]?.heatSink).toBe('RHS');
    expect(portName(pluggable.ports[0]!, 3)).toBe('4');
    expect(faceRows(pluggable.ports)).toHaveLength(2);
    expect(pluggable.defaultProfileId).toBe('split');
  });

  it('builds rackFrame, rackDesign, project, and library with defaults and overrides', () => {
    const side = newSideElement('sp-l', 'sidepod', 'left', { depthMm: 1200, units: 42 });
    const frame = rackFrame({ id: 'orv3-1', kind: 'orv3', unitSystem: 'OU', units: 44, sideElements: [side] });
    expect(normalizeRack(frame)).toBe(frame);
    expect(frame.unitSystem).toBe('OU');
    expect(frame.sideElements).toHaveLength(1);

    const design = rackDesign({ id: 'rd-1', name: 'Leaf Rack', templateId: frame.id, abbr: 'LR' });
    expect(design.templateId).toBe('orv3-1');
    expect(design.abbr).toBe('LR');

    const sw = device({ id: 'sw-1', name: 'Leaf Switch' });
    const proj = project({ name: 'Lab', devices: [sw], racks: [frame], rackDesigns: [design] });
    expect(proj.devices).toHaveLength(1);
    expect(proj.racks).toHaveLength(1);

    const lib = library({ devices: [sw], racks: [frame] });
    expect(lib.devices.get('sw-1')?.name).toBe('Leaf Switch');
    expect(lib.racks.get('orv3-1')?.unitSystem).toBe('OU');
    expect(lib.optics.items().length).toBeGreaterThan(0);
    expect(lib.cableMedia.items().length).toBeGreaterThan(0);
  });
});
