import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import { assignTiles } from './assign';
import { planCrossCables } from './cross-cables';
import { newColo, newLayout, withColo } from './factory';
import { addRowAfter } from './insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('DC Layout BOM and port-attached breakout cable pooling', () => {
  const swOsfp = device({
    id: 'tg-osfp',
    category: 'tester',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G'] })],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const lib = library({ devices: [swOsfp, swQsfpdd, mmcHousing] });

  it('pools port-attached trunks and breakout cables across single-colo and multi-colo layouts and deducts wired cross-rack legs', () => {
    const por = rackDesign({
      id: 'por',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    const r0 = addRowAfter(newLayout('hall-por', 'Hall'));
    const singleLayout = assignTiles(lib, (id) => (id === por.id ? por : undefined), r0.layout, [{ rowId: r0.id!, tile: 0 }], por.id).layout;
    const singleBom = buildDcBom(lib, (id) => (id === por.id ? por : undefined), singleLayout);
    expect(singleBom.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(singleBom.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);
    expect(bomToCsv(singleBom)).toContain('18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)');

    const tgRack = rackDesign({
      id: 'tg-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    tgRack.crossRack = toggleCrossRack(tgRack, Array.from({ length: 8 }, (_, i) => ({ placementId: 'tg1', portRef: `osfp/${i + 1}` })), lib).crossRack;

    const swHalfRack = rackDesign({
      id: 'sw-half',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }),
          portSettings: Object.fromEntries(
            Array.from({ length: 18 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' }]),
          ),
        },
      ],
    });
    swHalfRack.crossRack = toggleCrossRack(swHalfRack, Array.from({ length: 18 }, (_, i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })), lib).crossRack;
    expect(buildRackBom(lib, swHalfRack).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(5);

    const designs = (id: string) => (id === tgRack.id ? tgRack : id === swHalfRack.id ? swHalfRack : undefined);
    const r = addRowAfter(newLayout('hall-x', 'Optical Hall'));
    let layout: DcLayout = withColo(r.layout, { rows: r.layout.colos[0]!.rows.map((row) => ({ ...row, tileCount: 3 })) });
    layout = assignTiles(lib, designs, layout, [{ rowId: r.id!, tile: 0 }], tgRack.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: r.id!, tile: 1 }, { rowId: r.id!, tile: 2 }], swHalfRack.id).layout;
    expect(buildDcBom(lib, designs, layout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    const [aTg, aSw1] = layout.assignments;
    const plannedCross = planCrossCables(
      lib,
      designs,
      layout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: aSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [{ assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/1' }, { assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/2' }],
      'mpo12-4xlc-smf-breakout',
    );
    expect(plannedCross.error).toBeUndefined();
    const wiredLayout: DcLayout = { ...layout, crossCables: plannedCross.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };
    expect(computeDcMetrics(lib, designs, wiredLayout).warnings).toEqual([]);
    const wiredGroups = buildDcBomGroups(lib, designs, wiredLayout);
    expect(wiredGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);

    const baseMulti = newLayout('multi-colo', 'Multi-Colo DC');
    const twoColo: DcLayout = { ...baseMulti, colos: [...baseMulti.colos, newColo('colo-2', 'C02', 25000, 0)] };
    const rc1 = addRowAfter(twoColo, undefined, 'colo-1');
    const rc2 = addRowAfter(rc1.layout, undefined, 'colo-2');
    let multiLayout = assignTiles(lib, designs, rc2.layout, [{ rowId: rc1.id!, tile: 0 }], tgRack.id).layout;
    multiLayout = assignTiles(lib, designs, multiLayout, [{ rowId: rc2.id!, tile: 0 }, { rowId: rc2.id!, tile: 1 }], swHalfRack.id).layout;
    expect(buildDcBom(lib, designs, multiLayout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    const [mcTg, mcSw1] = multiLayout.assignments;
    const plannedMulti = planCrossCables(
      lib,
      designs,
      multiLayout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: mcSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [{ assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/1' }, { assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/2' }],
      'mpo12-4xlc-smf-breakout',
    );
    const wiredMulti: DcLayout = { ...multiLayout, crossCables: plannedMulti.cables.map((c, idx) => ({ id: `xcc-${idx + 1}`, ...c })) };
    expect(computeDcMetrics(lib, designs, wiredMulti).warnings).toEqual([]);
    const wiredMultiGroups = buildDcBomGroups(lib, designs, wiredMulti);
    expect(wiredMultiGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredMultiGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);
  });
});
