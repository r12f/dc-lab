import { formatGbps } from '../units';
import { describe, expect, it } from 'vitest';
import { isDirectAttach } from '../optics/cable-types';
import { cableTreePlacement, opticFamily, opticTreePlacement, reachOrder } from '../optics/grouping';
import { CABLE_SCHEMA, type CableMedia } from '../optics/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { buildTree } from '../../ui/sidebar-tree';

describe('optic grouping', () => {
  it('QSFP variants share one family', () => {
    expect(['QSFP+', 'QSFP28', 'QSFP56', 'QSFP112'].map(opticFamily)).toEqual(['QSFP', 'QSFP', 'QSFP', 'QSFP']);
    expect(opticFamily('QSFP-DD')).toBe('QSFP-DD');
    expect(opticFamily('QSFP-DD800')).toBe('QSFP-DD');
    expect(opticFamily('SFP28')).toBe('SFP');
  });
  it('reach sorts short to long', () => {
    const r = ['ZR', 'LR4', 'DR8', 'SR4', '2xDR4', 'FR4', 'DR4', 'ER4'];
    expect([...r].sort((a, b) => reachOrder(a) - reachOrder(b))).toEqual(['SR4', 'DR4', '2xDR4', 'DR8', 'FR4', 'LR4', 'ER4', 'ZR']);
  });
  it('tree: QSFP-DD and QSFP folders, speeds high to low, every speed has SR..LR', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const tree = buildTree(lib.optics.items().map((o) => ({ id: o.id, name: o.name, ...opticTreePlacement(o) })));
    const optics = tree.folders[0];
    expect(optics.label).toBe('Optic Module');
    expect(optics.folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP', 'SFP', 'ELSFP']);
    const [qsfpdd, qsfp] = [optics.folders[1], optics.folders[2]];
    expect(qsfpdd.folders.flatMap((s) => s.items).every((i) => lib.optics.get(i.id)!.formFactor === 'QSFP-DD')).toBe(true);
    expect(qsfp.folders.flatMap((s) => s.items).some((i) => lib.optics.get(i.id)!.formFactor === 'QSFP-DD')).toBe(false);
    for (const speed of [...qsfpdd.folders, ...qsfp.folders]) {
      const reaches = speed.items.map((i) => lib.optics.get(i.id)!.reach);
      expect(reaches.some((r) => /SR/.test(r)), speed.label).toBe(true);
      expect(reaches.some((r) => /LR/.test(r)), speed.label).toBe(true);
    }
  });
});

describe('optics & cables tree', () => {
  it('top level: Optic Module, DAC, AEC, AOC, Power, SMF, MMF, Other; DAC/AEC/AOC by speed', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const tree = buildTree([
      ...lib.optics.items().map((o) => ({ id: o.id, name: o.name, ...opticTreePlacement(o) })),
      ...lib.cableMedia.items().map((c) => ({ id: c.id, name: c.name, ...cableTreePlacement(c) })),
    ]);
    expect(tree.folders.map((f) => f.label)).toEqual([
      'Optic Module', 'DAC', 'AEC', 'AOC', 'Power', 'Single-mode fiber (SMF)', 'Multimode fiber (MMF)', 'Other',
    ]);
    const folder = (...path: string[]) => path.reduce((n, p) => n.folders.find((f) => f.label === p)!, tree);
    expect(folder('DAC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP-DD<->2xQSFP', 'QSFP', 'SFP']);
    expect(folder('DAC', 'OSFP').folders.map((f) => f.label)).toEqual(['1.6T', '800G']);
    expect(folder('DAC', 'QSFP-DD').folders.map((f) => f.label)).toEqual(['800G', '400G']);
    expect(folder('AEC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD']);
    expect(folder('AEC', 'OSFP').folders.map((f) => f.label)).toEqual(['1.6T', '800G']);
    expect(folder('AOC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP']);
    expect(folder('Single-mode fiber (SMF)', 'MMC-16F<->MPO-8F').items.map((i) => i.id))
      .toEqual(['mmc16-mpo8-160f-trunk-smf']);
    expect(folder('Single-mode fiber (SMF)', 'MMC-16F').folders).toEqual([]);
    expect(folder('Power').folders.map((f) => f.label)).toEqual(['C13<->C14', 'C19<->C20']);
    for (const top of tree.folders.slice(1)) expect(top.items, top.label).toEqual([]);
  });

  it('direct-attach cables group by connector family with breakout count', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    expect(cableTreePlacement(lib.cableMedia.get('dac-400g-qsfpdd-2x200g')!).path)
      .toEqual(['DAC', 'QSFP-DD<->2xQSFP', '400G']);
    expect(cableTreePlacement(lib.cableMedia.get('dac-100g')!).path)
      .toEqual(['DAC', 'QSFP', '100G']);
    expect(cableTreePlacement(lib.cableMedia.get('dac-25g-sfp28')!).path)
      .toEqual(['DAC', 'SFP', '25G']);
    expect(cableTreePlacement(lib.cableMedia.get('aoc-100g')!).path)
      .toEqual(['AOC', 'QSFP', '100G']);
    expect(cableTreePlacement(lib.cableMedia.get('dac-1600g')!).path)
      .toEqual(['DAC', 'OSFP', '1.6T']);
    expect(cableTreePlacement(lib.cableMedia.get('dac-800g-qsfpdd')!).path)
      .toEqual(['DAC', 'QSFP-DD', '800G']);

    const makeDac = (id: string, a: CableMedia['ends']['a'], b: CableMedia['ends']['b'], speedGbps?: number): CableMedia => ({
      schema: CABLE_SCHEMA,
      id,
      name: id,
      type: 'copper-dac',
      ends: { a, b },
      mapping: 'straight',
      color: '#60a5fa',
      speedGbps,
    });
    expect(cableTreePlacement(makeDac('same-family', { count: 1, connector: 'QSFP28' }, { count: 1, connector: 'QSFP56' }, 200)).path)
      .toEqual(['DAC', 'QSFP', '200G']);
    expect(cableTreePlacement(makeDac('same-breakout', { count: 2, connector: 'QSFP56' }, { count: 2, connector: 'QSFP28' }, 400)).path)
      .toEqual(['DAC', '2xQSFP', '400G']);
    expect(cableTreePlacement(makeDac('breakout-a', { count: 2, connector: 'QSFP56' }, { count: 1, connector: 'QSFP-DD' }, 400)).path)
      .toEqual(['DAC', '2xQSFP<->QSFP-DD', '400G']);
  });

  it('direct-attach speed folders sort high to low with Other last', () => {
    const speeds: (number | undefined)[] = [25, undefined, 400, 1600, 100, 800, 200];
    const cables: CableMedia[] = speeds.map((speedGbps, idx) => ({
      schema: CABLE_SCHEMA,
      id: `dac-speed-${idx}`,
      name: `DAC ${speedGbps ?? 'none'}`,
      type: 'copper-dac',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
      mapping: 'straight',
      color: '#60a5fa',
      speedGbps,
    }));
    const tree = buildTree(cables.map((c) => ({ id: c.id, name: c.name, ...cableTreePlacement(c) })));
    const osfp = tree.folders[0].folders[0];
    expect(osfp.folders.map((f) => f.label)).toEqual(['1.6T', '800G', '400G', '200G', '100G', '25G', 'Other']);
  });

  it('fiber, power, and other built-in cables keep their placement unchanged', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const expected: Record<string, { path: string[]; pathOrder: (number | string)[] }> = {
      'async-octal-68pin-8xrj45': { path: ['Other', '68-pin<->RJ45'], pathOrder: [7, '68-pin<->RJ45'] },
      cat6a: { path: ['Other', 'RJ45'], pathOrder: [7, 'RJ45'] },
      'lc-om4': { path: ['Multimode fiber (MMF)', 'LC'], pathOrder: [6, 'LC'] },
      'lc-smf': { path: ['Single-mode fiber (SMF)', 'LC'], pathOrder: [5, 'LC'] },
      'mmc-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16F'], pathOrder: [5, 'MMC-16F'] },
      'mmc16-144f-trunk-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16F'], pathOrder: [5, 'MMC-16F'] },
      'mmc16-288f-trunk-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16F'], pathOrder: [5, 'MMC-16F'] },
      'mmc16-2x-to-mpo8-4x-shuffle-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16M<->MPO-8F'], pathOrder: [5, 'MMC-16M<->MPO-8F'] },
      'mmc16-2xmpo8-y-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16M<->MPO-8F'], pathOrder: [5, 'MMC-16M<->MPO-8F'] },
      'mmc16-mpo8-160f-trunk-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16F<->MPO-8F'], pathOrder: [5, 'MMC-16F<->MPO-8F'] },
      'mmc16-to-mpo8-smf': { path: ['Single-mode fiber (SMF)', 'MMC-16M<->MPO-8F'], pathOrder: [5, 'MMC-16M<->MPO-8F'] },
      'mpo12-4xlc-smf-breakout': { path: ['Single-mode fiber (SMF)', 'MPO-12F<->LC'], pathOrder: [5, 'MPO-12F<->LC'] },
      'mpo12-mmf': { path: ['Multimode fiber (MMF)', 'MPO-12F'], pathOrder: [6, 'MPO-12F'] },
      'mpo12-smf': { path: ['Single-mode fiber (SMF)', 'MPO-12F'], pathOrder: [5, 'MPO-12F'] },
      'mpo16-mmf': { path: ['Multimode fiber (MMF)', 'MPO-16F'], pathOrder: [6, 'MPO-16F'] },
      'mpo16-smf': { path: ['Single-mode fiber (SMF)', 'MPO-16F'], pathOrder: [5, 'MPO-16F'] },
      'mpo24-288f-trunk-smf': { path: ['Single-mode fiber (SMF)', 'MPO-24F'], pathOrder: [5, 'MPO-24F'] },
      'mpo8-160f-trunk-smf': { path: ['Single-mode fiber (SMF)', 'MPO-8M'], pathOrder: [5, 'MPO-8M'] },
      'mpo8-2x2-shuffle-smf': { path: ['Single-mode fiber (SMF)', 'MPO-8F'], pathOrder: [5, 'MPO-8F'] },
      'mpo8-4x2-shuffle-smf': { path: ['Single-mode fiber (SMF)', 'MPO-8F'], pathOrder: [5, 'MPO-8F'] },
      'mpo8-4x4-shuffle-smf': { path: ['Single-mode fiber (SMF)', 'MPO-8F'], pathOrder: [5, 'MPO-8F'] },
      'mpo8-smf': { path: ['Single-mode fiber (SMF)', 'MPO-8F'], pathOrder: [5, 'MPO-8F'] },
      'power-c13-c14': { path: ['Power', 'C13<->C14'], pathOrder: [4, 'C13<->C14'] },
      'power-c19-c20': { path: ['Power', 'C19<->C20'], pathOrder: [4, 'C19<->C20'] },
    };
    const nonDirect = lib.cableMedia.items().filter((c) => !isDirectAttach(c.type));
    expect(nonDirect.map((c) => c.id).sort()).toEqual(Object.keys(expected).sort());
    for (const c of nonDirect) {
      const place = cableTreePlacement(c);
      expect({ path: place.path, pathOrder: place.pathOrder }, c.id).toEqual(expected[c.id]);
    }
  });
});

describe('1.6T optics', () => {
  it('speed labels switch to T from 1000G', () => {
    expect(formatGbps(800)).toBe('800G');
    expect(formatGbps(1600)).toBe('1.6T');
    expect(formatGbps(3200)).toBe('3.2T');
  });
  it('OSFP has a 1.6T folder first, with SR..ZR reaches', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const tree = buildTree(lib.optics.items().map((o) => ({ id: o.id, name: o.name, ...opticTreePlacement(o) })));
    const osfp = tree.folders[0].folders[0];
    expect(osfp.folders.map((f) => f.label)).toEqual(['1.6T', '800G', '400G']);
    const reaches = osfp.folders[0].items.map((i) => lib.optics.get(i.id)!.reach);
    for (const r of [/SR/, /DR/, /FR/, /LR/, /ZR/]) expect(reaches.some((x) => r.test(x)), String(r)).toBe(true);
  });
});
