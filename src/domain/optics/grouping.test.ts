import { describe, expect, it } from 'vitest';
import { library } from '../../test/builders';
import { buildTree } from '../../ui/sidebar-tree';
import { isDirectAttach } from './cable-types';
import { cableTreePlacement, opticFamily, opticTreePlacement, reachOrder } from './grouping';
import { CABLE_SCHEMA, type CableMedia } from './types';

function makeCable(
  id: string,
  type: CableMedia['type'],
  a: CableMedia['ends']['a'],
  b: CableMedia['ends']['b'],
  speedGbps?: number,
): CableMedia {
  return {
    schema: CABLE_SCHEMA,
    id,
    name: id,
    type,
    ends: { a, b },
    mapping: 'straight',
    color: '#60a5fa',
    speedGbps,
  };
}

describe('optic grouping and ordering', () => {
  it('maps form-factor variants into shared families', () => {
    expect(['QSFP+', 'QSFP28', 'QSFP56', 'QSFP112'].map(opticFamily)).toEqual(['QSFP', 'QSFP', 'QSFP', 'QSFP']);
    expect(opticFamily('QSFP-DD')).toBe('QSFP-DD');
    expect(opticFamily('QSFP-DD800')).toBe('QSFP-DD');
    expect(opticFamily('SFP28')).toBe('SFP');
  });

  it('sorts reaches from shortest to longest', () => {
    const reaches = ['ZR', 'LR4', 'DR8', 'SR4', '2xDR4', 'FR4', 'DR4', 'ER4'];
    expect([...reaches].sort((a, b) => reachOrder(a) - reachOrder(b))).toEqual([
      'SR4',
      'DR4',
      '2xDR4',
      'DR8',
      'FR4',
      'LR4',
      'ER4',
      'ZR',
    ]);
  });

  it('places built-in optics under family folders with speeds descending from 1.6T', () => {
    const lib = library();
    const tree = buildTree(lib.optics.items().map((o) => ({ id: o.id, name: o.name, ...opticTreePlacement(o) })));
    const optics = tree.folders[0]!;
    expect(optics.label).toBe('Optic Module');
    expect(optics.folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP', 'SFP', 'ELSFP']);

    const [osfp, qsfpdd, qsfp] = [optics.folders[0]!, optics.folders[1]!, optics.folders[2]!];
    expect(osfp.folders.map((f) => f.label)).toEqual(['1.6T', '800G', '400G']);
    expect(qsfpdd.folders.flatMap((s) => s.items).every((i) => lib.optics.get(i.id)!.formFactor === 'QSFP-DD')).toBe(
      true,
    );
    expect(qsfp.folders.flatMap((s) => s.items).some((i) => lib.optics.get(i.id)!.formFactor === 'QSFP-DD')).toBe(
      false,
    );
    for (const speed of [...qsfpdd.folders, ...qsfp.folders]) {
      const reaches = speed.items.map((i) => lib.optics.get(i.id)!.reach);
      expect(reaches.some((r) => /SR/.test(r)), speed.label).toBe(true);
      expect(reaches.some((r) => /LR/.test(r)), speed.label).toBe(true);
    }
    const osfp1600Reaches = osfp.folders[0]!.items.map((i) => lib.optics.get(i.id)!.reach);
    for (const r of [/SR/, /DR/, /FR/, /LR/, /ZR/]) {
      expect(osfp1600Reaches.some((x) => r.test(x)), String(r)).toBe(true);
    }
  });
});

describe('cable tree placement', () => {
  it('groups optics and cables into canonical top-level folders with direct-attach sorted by family and speed', () => {
    const lib = library();
    const tree = buildTree([
      ...lib.optics.items().map((o) => ({ id: o.id, name: o.name, ...opticTreePlacement(o) })),
      ...lib.cableMedia.items().map((c) => ({ id: c.id, name: c.name, ...cableTreePlacement(c) })),
    ]);
    expect(tree.folders.map((f) => f.label)).toEqual([
      'Optic Module',
      'DAC',
      'AEC',
      'AOC',
      'Power',
      'Single-mode fiber (SMF)',
      'Multimode fiber (MMF)',
      'Other',
    ]);
    const folder = (...path: string[]) => path.reduce((n, p) => n.folders.find((f) => f.label === p)!, tree);
    expect(folder('DAC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP-DD<->2xQSFP', 'QSFP', 'SFP']);
    expect(folder('DAC', 'OSFP').folders.map((f) => f.label)).toEqual(['1.6T', '800G']);
    expect(folder('DAC', 'QSFP-DD').folders.map((f) => f.label)).toEqual(['800G', '400G']);
    expect(folder('AEC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD']);
    expect(folder('AEC', 'OSFP').folders.map((f) => f.label)).toEqual(['1.6T', '800G']);
    expect(folder('AOC').folders.map((f) => f.label)).toEqual(['OSFP', 'QSFP-DD', 'QSFP']);
    expect(folder('Single-mode fiber (SMF)', 'MMC-16F<->MPO-8F').items.map((i) => i.id)).toEqual([
      'mmc16-mpo8-160f-trunk-smf',
    ]);
    expect(folder('Single-mode fiber (SMF)', 'MMC-16F').folders).toEqual([]);
    expect(folder('Power').folders.map((f) => f.label)).toEqual(['C13<->C14', 'C19<->C20']);
    for (const top of tree.folders.slice(1)) expect(top.items, top.label).toEqual([]);
  });

  it('groups direct-attach cables by connector family with breakout counts and sorts speeds descending with Other last', () => {
    expect(
      cableTreePlacement(
        makeCable('same-family', 'copper-dac', { count: 1, connector: 'QSFP28' }, { count: 1, connector: 'QSFP56' }, 200),
      ).path,
    ).toEqual(['DAC', 'QSFP', '200G']);
    expect(
      cableTreePlacement(
        makeCable('same-breakout', 'copper-dac', { count: 2, connector: 'QSFP56' }, { count: 2, connector: 'QSFP28' }, 400),
      ).path,
    ).toEqual(['DAC', '2xQSFP', '400G']);
    expect(
      cableTreePlacement(
        makeCable('breakout-a', 'copper-dac', { count: 2, connector: 'QSFP56' }, { count: 1, connector: 'QSFP-DD' }, 400),
      ).path,
    ).toEqual(['DAC', '2xQSFP<->QSFP-DD', '400G']);
    expect(
      cableTreePlacement(
        makeCable('breakout-b', 'copper-dac', { count: 1, connector: 'QSFP-DD' }, { count: 2, connector: 'QSFP56' }, 400),
      ).path,
    ).toEqual(['DAC', 'QSFP-DD<->2xQSFP', '400G']);

    const speeds: (number | undefined)[] = [25, undefined, 400, 1600, 100, 800, 200];
    const cables = speeds.map((speedGbps, idx) =>
      makeCable(
        `dac-speed-${idx}`,
        'copper-dac',
        { count: 1, connector: 'OSFP' },
        { count: 1, connector: 'OSFP' },
        speedGbps,
      ),
    );
    const tree = buildTree(cables.map((c) => ({ id: c.id, name: c.name, ...cableTreePlacement(c) })));
    expect(tree.folders[0]!.folders[0]!.folders.map((f) => f.label)).toEqual([
      '1.6T',
      '800G',
      '400G',
      '200G',
      '100G',
      '25G',
      'Other',
    ]);
  });

  it('places non-direct fiber, power, and copper cables by media group and gendered endpoint connectors', () => {
    const cases: { cable: CableMedia; expected: { path: string[]; pathOrder: (number | string)[] } }[] = [
      {
        cable: makeCable('smf-same', 'fiber-sm', { count: 1, connector: 'LC' }, { count: 1, connector: 'LC' }),
        expected: { path: ['Single-mode fiber (SMF)', 'LC'], pathOrder: [5, 'LC'] },
      },
      {
        cable: makeCable(
          'smf-asym',
          'fiber-sm',
          { count: 1, connector: 'MMC-16', gender: 'male' },
          { count: 2, connector: 'MPO-8', gender: 'female' },
        ),
        expected: { path: ['Single-mode fiber (SMF)', 'MMC-16M<->MPO-8F'], pathOrder: [5, 'MMC-16M<->MPO-8F'] },
      },
      {
        cable: makeCable(
          'mmf-mpo',
          'fiber-mm',
          { count: 1, connector: 'MPO-12', gender: 'female' },
          { count: 1, connector: 'MPO-12', gender: 'female' },
        ),
        expected: { path: ['Multimode fiber (MMF)', 'MPO-12F'], pathOrder: [6, 'MPO-12F'] },
      },
      {
        cable: makeCable('pwr', 'power', { count: 1, connector: 'C13' }, { count: 1, connector: 'C14' }),
        expected: { path: ['Power', 'C13<->C14'], pathOrder: [4, 'C13<->C14'] },
      },
      {
        cable: makeCable('cat6a', 'other', { count: 1, connector: 'RJ45' }, { count: 1, connector: 'RJ45' }),
        expected: { path: ['Other', 'RJ45'], pathOrder: [7, 'RJ45'] },
      },
      {
        cable: makeCable('octal', 'other', { count: 1, connector: '68-pin' }, { count: 8, connector: 'RJ45' }),
        expected: { path: ['Other', '68-pin<->RJ45'], pathOrder: [7, '68-pin<->RJ45'] },
      },
    ];
    for (const { cable, expected } of cases) {
      expect(isDirectAttach(cable.type)).toBe(false);
      const place = cableTreePlacement(cable);
      expect({ path: place.path, pathOrder: place.pathOrder }, cable.id).toEqual(expected);
    }
  });
});
