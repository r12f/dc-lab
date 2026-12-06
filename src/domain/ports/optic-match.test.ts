import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { resolvePort } from '../device/port-settings';
import { connectorsMate } from '../optics/connectors';
import { newOptic, withPigtail } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { heatSinkOf } from './form-factors';
import {
  cableConnector,
  cablesPerPort,
  compatibleCables,
  compatibleOptics,
  connectorForReach,
  directAttachCables,
  expectedCableGender,
  modulesOfType,
  moduleType,
  opticFitsCage,
  pickOptic,
  portConnectors,
  reachOptions,
} from './optic-match';

describe('optic and cable matching for direct-attach and breakout DACs', () => {
  const osfpSwitch = device({
    id: 'sw-osfp',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G', '8x100G'],
      }),
    ],
  });
  const qsfpddSwitch = device({
    id: 'sw-qsfpdd',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
  });
  const qsfp56Server = device({
    id: 'srv-qsfp56',
    category: 'server',
    ports: [portGroup({ id: 'nic', formFactor: 'QSFP56', count: 2, speedGbps: 200, lanes: 4 })],
  });
  const qsfp112Tray = device({
    id: 'tray-qsfp112',
    category: 'server',
    ports: [
      portGroup({
        id: 'fe',
        formFactor: 'QSFP112',
        count: 4,
        speedGbps: 400,
        lanes: 4,
        breakoutModes: ['1x400G', '1x200G', '1x100G'],
      }),
    ],
  });
  const lib = library({ devices: [osfpSwitch, qsfpddSwitch, qsfp56Server, qsfp112Tray] });

  it('keeps DAC, AEC, and AOC as cable media types rather than optics', () => {
    expect(lib.optics.items().some((o) => /DAC|AEC|AOC/.test(o.reach))).toBe(false);
    const types = new Set(lib.cableMedia.items().map((c) => c.type));
    expect(types.has('copper-dac')).toBe(true);
    expect(types.has('aec')).toBe(true);
    expect(types.has('aoc')).toBe(true);
  });

  it('offers DAC, AEC, and AOC reaches on 800G OSFP and matches each speed and cage', () => {
    const osfp = osfpSwitch.ports[0]!;
    expect(reachOptions(lib, osfp, '1x800G')).toEqual(expect.arrayContaining(['DAC', 'AEC', 'AOC']));
    expect(compatibleCables(lib, osfp, undefined, 'AEC', '1x800G').map((c) => c.id)).toEqual(['aec-800g']);
    expect(compatibleCables(lib, osfp, undefined, 'DAC', '1x800G').map((c) => c.id)).toEqual(['dac-800g']);

    const qdd = qsfpddSwitch.ports[0]!;
    expect(compatibleCables(lib, qdd, undefined, 'AOC', '1x400G').map((c) => c.id)).toEqual(['aoc-400g-qsfpdd']);
  });

  it('resolves direct-attach reach without a transceiver and excludes direct-attach from optical cable lists', () => {
    const osfp = osfpSwitch.ports[0]!;
    const resolved = resolvePort(lib, osfpSwitch, 'osfp/1', {
      id: 'p',
      name: 'p',
      groupDefaults: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
      overrides: {},
    });
    expect(resolved?.optic).toBeUndefined();
    expect(resolved?.cableId).toBe('aec-800g');

    const dr = lib.optics.get('osfp-800g-2xdr4')!;
    expect(compatibleCables(lib, osfp, dr).some((c) => ['copper-dac', 'aec', 'aoc'].includes(c.type))).toBe(false);
  });

  it('offers breakout DAC on 200G QSFP56 and backward-compatible QSFP112 cages at 200G and 100G', () => {
    const qsfp56 = qsfp56Server.ports[0]!;
    expect(reachOptions(lib, qsfp56, '1x200G')).toContain('DAC');
    expect(directAttachCables(lib, qsfp56, '1x200G').map((c) => c.id)).toEqual(['dac-400g-qsfpdd-2x200g']);
    expect(compatibleCables(lib, qsfp56, undefined, 'DAC', '1x200G').map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);

    const trayFe = qsfp112Tray.ports[0]!;
    expect(reachOptions(lib, trayFe, '1x200G')).toContain('DAC');
    expect(directAttachCables(lib, trayFe, '1x200G').map((c) => c.id)).toContain('dac-400g-qsfpdd-2x200g');

    expect(reachOptions(lib, trayFe, '1x100G')).toEqual(expect.arrayContaining(['DAC', 'AOC']));
    expect(directAttachCables(lib, trayFe, '1x100G').map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
  });
});

describe('optic-match cable connectors and compatibility', () => {
  const sw = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const lib = library({ devices: [sw] });
  const resolveWithReach = (reach: string) =>
    resolvePort(lib, sw, 'osfp/1', { id: 'p', name: 'P', groupDefaults: { osfp: { reach } }, overrides: {} })!;

  it('uses the cage form factor and matches only DAC, AEC, or AOC when no optic is installed', () => {
    const resolved = resolveWithReach('');
    expect(resolved.optic).toBeUndefined();
    expect(cableConnector(resolved.group, resolved.optic, resolved.reach)).toBe('OSFP');
    const cables = compatibleCables(lib, resolved.group, resolved.optic, resolved.reach, resolved.mode);
    expect(cables.length).toBeGreaterThan(0);
    expect(cables.every((c) => ['copper-dac', 'aec', 'aoc'].includes(c.type) && c.speedGbps === 800)).toBe(true);
  });

  it('uses the transceiver fiber connector when an optic module is installed', () => {
    const resolved = resolveWithReach('2xDR4');
    expect(cableConnector(resolved.group, resolved.optic, resolved.reach)).toBe('MPO-12');
  });

  it('filters modules by cage heat sink and omits RHS-only reaches on IHS cages', () => {
    const ihs = portGroup({ id: 'osfp-ihs', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' });
    const rhs = portGroup({ id: 'osfp-rhs', formFactor: 'OSFP', count: 4, speedGbps: 1600, lanes: 8 });
    expect([heatSinkOf(ihs), heatSinkOf(rhs)]).toEqual(['IHS', 'RHS']);
    expect(modulesOfType(lib, ihs, '2xDR4').every((o) => heatSinkOf(o) === 'IHS')).toBe(true);
    expect(modulesOfType(lib, rhs, '2xDR4').every((o) => heatSinkOf(o) === 'RHS')).toBe(true);
    expect(modulesOfType(lib, ihs, '2xDR4').length).toBeGreaterThan(0);
    expect(opticFitsCage(ihs, lib.optics.get('osfp-800g-2xdr4')!)).toBe(false);
    expect(opticFitsCage(ihs, lib.optics.get('osfp-800g-2xdr4-ihs')!)).toBe(true);
    expect(reachOptions(lib, ihs, '1x800G')).not.toContain('SR4');

    const qdd = portGroup({ id: 'qdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 });
    expect(heatSinkOf(qdd)).toBe('RHS');
    expect(modulesOfType(lib, qdd, 'DR4').length).toBeGreaterThan(0);
  });

  it('reports connectorsPerPort on passive multi-connector fiber ports and matches MTP-12F cables to MPO-12 transceivers', () => {
    const stacked = portGroup({
      id: 'fm1',
      formFactor: 'MMC-16',
      count: 10,
      speedGbps: 0,
      lanes: 32,
      cableGender: 'male',
      connectorsPerPort: 2,
      connectorLayout: 'stacked',
    });
    expect(portConnectors(stacked)).toEqual({ count: 2, connector: 'MMC-16', cableGender: 'male' });

    const mtpCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mtp12-smf',
      name: 'MTP-12F SMF patch',
      type: 'fiber-sm',
      fiberCount: 12,
      mapping: 'straight',
      polarity: 'B',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MTP-12', gender: 'female' },
        b: { count: 1, connector: 'MTP-12', gender: 'female' },
      },
    };
    const mtpLib = library({ devices: [sw], cableMedia: [mtpCable] });
    const dr8Optic = mtpLib.optics
      .items()
      .find(
        (o) =>
          (o.packaging ?? 'module') === 'module' &&
          /^MPO-12$/i.test(o.fiberConnector) &&
          o.formFactor === 'OSFP' &&
          o.speedGbps === 800,
      )!;
    expect(dr8Optic).toBeDefined();
    expect(expectedCableGender(sw.ports[0]!, dr8Optic)).toBe('female');
    expect(compatibleCables(mtpLib, sw.ports[0]!, dr8Optic, dr8Optic.reach, '1x800G').some((c) => c.id === mtpCable.id)).toBe(
      true,
    );
  });

  it('filters reach options by cage speed and heat sink and matches cables to optic fiber connectors', () => {
    const ihs800 = portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' });
    const rhs1600 = portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 1600, lanes: 8, heatSink: 'RHS' });
    expect(reachOptions(lib, ihs800, '1x800G')).toEqual(expect.arrayContaining(['2xDR4', '2xFR4', 'DR8', 'DAC']));
    expect(reachOptions(lib, ihs800, '1x800G')).not.toContain('SR4');
    expect(reachOptions(lib, rhs1600, '1x1600G')).toEqual(expect.arrayContaining(['2xDR4', 'SR4', 'DR4']));

    const fr4 = lib.optics.get('osfp-800g-2xfr4');
    expect(compatibleCables(lib, ihs800, fr4).map((c) => c.ends.a.connector)).toEqual(expect.arrayContaining(['LC']));
    expect(
      compatibleCables(lib, ihs800, fr4).every(
        (c) => (c.ends.a.connector === 'LC' || c.ends.b.connector === 'LC') && c.type === 'fiber-sm',
      ),
    ).toBe(true);
    const sr4 = lib.optics.get('qsfp28-100g-sr4');
    expect(compatibleCables(lib, ihs800, sr4).map((c) => c.id)).toEqual(['mpo12-mmf']);
  });

  it('exposes engine reaches with no pluggable optics and matches port connectors on CPO fiber ports', () => {
    const cpo = portGroup({
      id: 'mpo',
      formFactor: 'MMC-16',
      count: 4,
      speedGbps: 800,
      lanes: 8,
      opticalEngine: 'cpo',
      cableGender: undefined,
      reaches: ['DR8', '2xDR4'],
    });
    expect(reachOptions(lib, cpo, '1x800G')).toEqual(['DR8', '2xDR4']);
    expect(compatibleOptics(lib, cpo, '1x800G')).toEqual([]);
    expect(compatibleCables(lib, cpo).map((c) => c.id)).toContain('mmc-smf');
    expect(
      compatibleCables(lib, cpo).every((c) => /^MMC/.test(c.ends.a.connector) || /^MMC/.test(c.ends.b.connector)),
    ).toBe(true);
  });

  it('derives portConnectors for dual-leg optics, empty cages, and CPO engine ports', () => {
    const osfp = sw.ports[0]!;
    expect(portConnectors(osfp, lib.optics.get('osfp-800g-2xdr4'))).toEqual({
      count: 2,
      connector: 'MPO-12',
      cableGender: 'female',
    });
    expect(portConnectors(osfp, lib.optics.get('osfp-800g-2xfr4'))).toEqual({ count: 2, connector: 'LC' });
    expect(portConnectors(osfp)).toBeUndefined();

    const cpo = portGroup({
      id: 'mpo',
      formFactor: 'MMC-16',
      count: 4,
      speedGbps: 800,
      lanes: 8,
      opticalEngine: 'cpo',
      cableGender: undefined,
      reaches: ['DR8', '2xDR4'],
    });
    expect(portConnectors(cpo)).toEqual({ count: 1, connector: 'MMC-16' });
  });

  it('matches cables to pigtail end connectors and counts one cable per leg', () => {
    const osfp = sw.ports[0]!;
    const pigtail = withPigtail(
      { ...newOptic('pt', 'pigtail'), formFactor: 'OSFP', speedGbps: 800, reach: '2xDR4' },
      { count: 2, connector: 'MPO-12', fiberType: 'fiber-sm', lengthM: 1 },
    );
    expect(
      compatibleCables(lib, osfp, pigtail).every(
        (c) =>
          c.type === 'fiber-sm' &&
          [c.ends.a.connector, c.ends.b.connector].some((x) => /MPO-(8|12)/.test(x)),
      ),
    ).toBe(true);
    expect(cablesPerPort(osfp, pigtail)).toBe(2);
  });
});

describe('module type grouping and auto-pick', () => {
  const qsfpdd = portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x100G'] });
  const qsfp28 = portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4, breakoutModes: ['1x100G'] });
  const osfpIhs = portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] });
  const qsfp28Switch = device({ id: 'sw-q28', ports: [qsfp28] });
  const lib = library({ devices: [qsfp28Switch] });

  it('normalizes reach variants to canonical module types', () => {
    expect(['2xDR4', '2xDR4 LPO', '2xDR4-2', '2xDR4+'].map(moduleType)).toEqual(['2xDR4', '2xDR4', '2xDR4', '2xDR4']);
    expect(['DR4-2', 'PSM4', 'DR4'].map(moduleType)).toEqual(['DR4', 'DR4', 'DR4']);
  });

  it('matches backward-compatible QSFP56 and QSFP28 modules on a QSFP-DD port in descending speed order', () => {
    const dr4 = modulesOfType(lib, qsfpdd, 'DR4');
    expect(dr4.map((o) => o.id)).toEqual(expect.arrayContaining(['qsfpdd-400g-dr4', 'qsfp56-200g-dr4', 'qsfp28-100g-psm4']));
    expect(dr4.every((o) => o.speedGbps <= 400)).toBe(true);
    expect(dr4[0]?.speedGbps).toBe(400);
  });

  it('excludes QSFP-DD and >100G modules on a QSFP28 port and names 100G DR4 as PSM4', () => {
    const all = reachOptions(lib, qsfp28, '1x100G').flatMap((t) => modulesOfType(lib, qsfp28, t));
    expect(all.length).toBeGreaterThan(0);
    expect(all.some((o) => o.formFactor === 'QSFP-DD' || o.speedGbps > 100)).toBe(false);
    expect(modulesOfType(lib, qsfp28, 'PSM4').map((o) => o.id)).toEqual(['qsfp28-100g-psm4']);
    expect(reachOptions(lib, qsfp28, '1x100G')).toContain('PSM4');
    expect(reachOptions(lib, qsfp28, '1x100G')).not.toContain('DR4');
    expect(reachOptions(lib, qsfpdd, '1x400G')).toContain('DR4');
  });

  it('picks the plain module at mode speed, preserves a compatible slower pin, and avoids pigtail/LPO by default', () => {
    expect(pickOptic(lib, qsfpdd, '1x400G', 'DR4')?.id).toBe('qsfpdd-400g-dr4');
    expect(pickOptic(lib, qsfpdd, '1x100G', 'DR4')?.id).toBe('qsfp28-100g-psm4');
    expect(pickOptic(lib, qsfpdd, '1x400G', 'DR4', 'qsfp56-200g-dr4')?.id).toBe('qsfp56-200g-dr4');
    expect(pickOptic(lib, qsfpdd, '1x400G', 'FR4', 'qsfp56-200g-dr4')?.reach).toBe('FR4');
    expect(pickOptic(lib, osfpIhs, '2x400G', '2xDR4')?.id).toBe('osfp-800g-2xdr4-ihs');
    expect(lib.optics.get('osfp-800g-2xdr4-2km')).toBeUndefined();
  });

  it('maps reach families to fiber connectors and filters compatible cables accordingly', () => {
    for (const reach of ['DR4', 'PSM4', '2xDR4', 'SR4']) expect(connectorForReach(reach), reach).toBe('MPO-12');
    for (const reach of ['DR1', 'FR4', 'LR4', '2xFR4', 'ER4', 'ZR']) expect(connectorForReach(reach), reach).toBe('LC');
    expect(connectorsMate(connectorForReach('DR4')!, 'MPO-8')).toBe(true);
    expect(connectorForReach('DAC')).toBeUndefined();

    for (const optic of lib.optics.items()) {
      const expected = connectorForReach(optic.reach);
      if (!expected || !optic.fiberConnector) continue;
      expect(
        connectorsMate(expected, optic.fiberConnector.replace(/^\d+x\s*/i, '')),
        `${optic.id} ${optic.reach} ${optic.fiberConnector}`,
      ).toBe(true);
    }

    const cablesFor = (reach: string) => {
      const resolved = resolvePort(lib, qsfp28Switch, 'qsfp28/1', {
        id: 'x',
        name: 'x',
        groupDefaults: { qsfp28: { reach } },
        overrides: {},
      })!;
      return compatibleCables(lib, resolved.group, resolved.optic, resolved.reach, resolved.mode);
    };
    const dr4 = cablesFor('DR4');
    const dr1 = cablesFor('DR1');
    expect(dr4.length).toBeGreaterThan(0);
    expect(dr4.every((c) => [c.ends.a.connector, c.ends.b.connector].some((x) => /MPO/.test(x)))).toBe(true);
    expect(dr4.some((c) => c.ends.a.connector === 'LC' && c.ends.b.connector === 'LC')).toBe(false);
    expect(dr1.length).toBeGreaterThan(0);
    expect(dr1.every((c) => [c.ends.a.connector, c.ends.b.connector].includes('LC'))).toBe(true);
  });
});
