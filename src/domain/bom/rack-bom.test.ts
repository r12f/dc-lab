import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import type { ItemVariant } from '../items/types';
import type { CableMedia } from '../optics/types';
import { bomColumns } from './columns';
import { bomTreeToCsv } from './csv';
import { buildRackBom } from './rack-bom';
import { buildRackBomTree, treeLines } from './rack-bom-tree';
import { lineTotalW } from './types';

describe('rack BOM active cable and breakout power', () => {
  it('computes Unit W and Total W for SKU override, cable default, fixed item, active breakout, and passive DAC runs', () => {
    const aecSku: ItemVariant = {
      id: 'aec-800g-9w',
      name: 'AEC-800G-9W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'AEC-800G-9W',
      specs: { typicalW: 9 },
      properties: {},
    };
    const aecFixedSku: ItemVariant = {
      id: 'aec-800g-11w',
      name: 'AEC-800G-11W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'AEC-800G-11W',
      specs: { typicalW: 11 },
      properties: {},
    };
    const aecCopyMedia: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      type: 'aec',
      color: '#60a5fa',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
      mapping: 'straight',
      speedGbps: 800,
      powerWPerEnd: 9,
      maxLengthM: 7,
    };
    const aecBreakoutMedia: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'aec-800g-2x400g',
      name: '800G to 2x400G OSFP AEC',
      type: 'aec',
      color: '#38bdf8',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 2, connector: 'QSFP-DD' } },
      mapping: 'straight',
      speedGbps: 800,
      powerWPerEnd: 7,
      maxLengthM: 5,
    };

    const frame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800 });
    const gpuSrv = device({
      id: 'gpu-srv',
      name: 'GPU Server',
      category: 'server',
      height: { units: 8, system: 'RU' },
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw800 = device({
      id: 'sw-800',
      name: '800G Switch',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const sw400 = device({
      id: 'sw-400',
      name: '400G Switch',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 4 })],
    });

    const lib = library({
      devices: [gpuSrv, sw800, sw400],
      racks: [frame],
      cableMedia: [aecCopyMedia, aecBreakoutMedia],
      variants: [aecSku, aecFixedSku],
    });

    const d = rackDesign({
      id: 'd1',
      name: 'GPU Rack 1',
      templateId: frame.id,
      bomItems: { 'aec-800g@1.5': aecSku.id },
      placements: [
        newPlacement('srv', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw', sw800.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw400', sw400.id, 'SW2', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/1' }],
          to: [{ placementId: 'sw', portRef: 'osfp/1' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c2',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/2' }],
          to: [{ placementId: 'sw', portRef: 'osfp/2' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c3',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/3' }],
          to: [{ placementId: 'sw', portRef: 'osfp/3' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c4',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/4' }],
          to: [{ placementId: 'sw', portRef: 'osfp/4' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c5',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw', portRef: 'osfp/9' }],
          to: [{ placementId: 'sw', portRef: 'osfp/10' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
          itemId: aecFixedSku.id,
        },
        {
          id: 'c6',
          mediaId: 'aec-800g-2x400g',
          from: [{ placementId: 'sw', portRef: 'osfp/11' }],
          to: [
            { placementId: 'sw400', portRef: 'qsfpdd/1' },
            { placementId: 'sw400', portRef: 'qsfpdd/2' },
          ],
          route: 'left',
          lengthM: 2,
          quantity: 2,
        },
        {
          id: 'c7',
          mediaId: 'dac-800g',
          from: [{ placementId: 'sw', portRef: 'osfp/14' }],
          to: [{ placementId: 'sw', portRef: 'osfp/15' }],
          route: 'left',
          lengthM: 1,
          quantity: 2,
        },
      ],
    });

    const flat = buildRackBom(lib, d).filter((l) => l.kind === 'cable');
    const byKey = new Map(flat.map((l) => [l.key, l]));

    expect(byKey.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    expect(byKey.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g-copy@1.5')!)).toBe(36);

    expect(byKey.get(`cable:aec-800g@1.5#${aecFixedSku.id}`)).toMatchObject({ qty: 1, unitW: 22, itemFixed: true });

    expect(byKey.get('cable:aec-800g-2x400g@2')).toMatchObject({ qty: 2, unitW: 21 });
    expect(lineTotalW(byKey.get('cable:aec-800g-2x400g@2')!)).toBe(42);

    const uiTotalCol = bomColumns([]).find((c) => c.header === 'Total W')!;
    expect(byKey.get('cable:dac-800g@1')).toMatchObject({ qty: 2, unitW: 0 });
    expect(uiTotalCol.cell(byKey.get('cable:dac-800g@1')!)).toBe('');
    expect(uiTotalCol.cell(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    const tree = buildRackBomTree(lib, d)!;
    const treeCableMap = new Map(treeLines(tree).filter((l) => l.kind === 'cable').map((l) => [l.key, l]));
    expect(treeCableMap.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(treeCableMap.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });

    const csv = bomTreeToCsv(tree);
    expect(csv).toContain('2,800G OSFP AEC 1.5 m,Cable,Acme AEC-800G-9W,2,,18,36,');
    expect(csv).toContain('2,800G OSFP AEC (copy) 1.5 m,Cable,Generic 800G OSFP AEC (copy),2,,18,36,');
  });

  it('pairs trunk and breakout unwired port-attached cables within one rack without double-billing Qty', () => {
    const breakoutAec4x100: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'vendora-400g-4x100g-aec',
      name: 'VendorA 400G 4x100G AEC',
      type: 'aec',
      mapping: 'straight',
      color: '#8b5cf6',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: { a: { connector: 'QSFP-DD', count: 1 }, b: { connector: 'QSFP28', count: 4 } },
    };
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      power: { typicalW: 0, maxW: 0 },
      ports: [
        portGroup({
          id: 'qsfpdd',
          label: 'QSFP-DD',
          formFactor: 'QSFP-DD',
          count: 8,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['4x100G'],
        }),
      ],
    });
    const srv = device({
      id: 'srv-100',
      category: 'server',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [sw, srv], racks: [frame], cableMedia: [breakoutAec4x100] });

    const combinedRack = rackDesign({
      id: 'combined',
      name: 'Combined Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        ...[1, 2, 3, 4].map((i) => ({
          ...newPlacement(`srv${i}`, srv.id, `SRV${i}`, {
            kind: 'rack' as const,
            position: (i - 1) * 2 + 1,
            face: 'front' as const,
          }),
          groupSettings: { qsfp28: { reach: 'AEC' as const, cableId: breakoutAec4x100.id } },
        })),
      ],
    });

    const combinedBom = buildRackBom(lib, combinedRack);
    const combinedCable = combinedBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(combinedCable).toMatchObject({ qty: 1, unitW: 50 });
    expect(lineTotalW(combinedCable)).toBe(50);

    const combinedTreeLines = treeLines(buildRackBomTree(lib, combinedRack));
    expect(
      combinedTreeLines
        .filter((l) => l.itemTypeId === breakoutAec4x100.id)
        .map((l) => ({ key: l.key, qty: l.qty, unitW: l.unitW, totalW: lineTotalW(l) })),
    ).toEqual([{ key: `portcable:${breakoutAec4x100.id}`, qty: 1, unitW: 50, totalW: 50 }]);
    expect(combinedTreeLines.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(50);
  });
});
