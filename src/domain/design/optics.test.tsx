import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { rackSummary } from '../../features/layout/rack-summary';
import { RowDrawing } from '../../features/layout/row-drawing';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { lineTotalW } from '../bom/types';
import type { ItemVariant } from '../items/types';
import { assignTiles } from '../layout/assign';
import { crossPairLengths, planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { cableRunEndOrientation, compatibleWiredLegsByPort } from './cabling';
import { toggleCrossRack } from './cross-rack';
import { designIssues } from './issues';
import { computeRackMetrics } from './metrics';
import { activeCableW, portItemCounts, unwiredPortCableLegs } from './optics';
import { newPlacement } from './placement';
import type { CableRun, RackDesign } from './types';

describe('Port: any in-rack cable deduction from port-attached cables and active power', () => {
  const frame = rackFrame({
    id: 'rack-48',
    units: 48,
    sideElements: [
      {
        id: 'pdu-bay-l',
        name: 'PDU bay L',
        side: 'left',
        widthMm: 100,
        depthMm: 1000,
        slots: [{ position: 1, units: 48 }],
        weightKg: 5,
        accepts: ['pdu'],
        faces: 'rear',
        inside: true,
      },
    ],
  });

  const osfpSwitch = device({
    id: 'sw-osfp',
    name: '8x800G OSFP Switch',
    power: { typicalW: 1600, maxW: 2800 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G'],
      }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  });
  const qsfpddSwitch = device({
    id: 'sw-qdd',
    power: { typicalW: 500, maxW: 800 },
    psus: { count: 2, inlet: 'C14', ratedW: 1000 },
    ports: [
      portGroup({
        id: 'qsfpdd',
        formFactor: 'QSFP-DD',
        count: 8,
        speedGbps: 400,
        lanes: 8,
        breakoutModes: ['1x400G', '4x100G'],
      }),
    ],
  });
  const mgmtSwitch = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
  });
  const fiberHousing = device({
    id: 'fiber-housing',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        formFactor: 'MPO-8',
        count: 24,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
      }),
    ],
  });
  const vPdu = device({
    id: 'pdu-v',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34600 },
    ports: [portGroup({ id: 'bank-a-c19', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
  });

  const acmeAecSku: ItemVariant = {
    id: 'acme-aec-800g',
    name: 'Acme ACME-AEC-800G',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'ACME-AEC-800G',
    specs: { typicalW: 10 },
    properties: {},
  };
  const breakoutAec4x100: CableMedia = {
    ...newCable('vendora-400g-4x100g-aec'),
    name: 'VendorA 400G 4x100G AEC',
    type: 'aec',
    speedGbps: 400,
    powerWPerEnd: 10,
    ends: {
      a: { count: 1, connector: 'QSFP-DD' },
      b: { count: 4, connector: 'QSFP28' },
    },
  };

  it('deducts all OSFP AEC ports on a full-capacity Port: any run across Rack BOM, CSV, and DC Layout', () => {
    const lib = library({ devices: [osfpSwitch, vPdu], racks: [frame], variants: [acmeAecSku] });

    const baseDesign = rackDesign({
      id: 'acme-switch-rack',
      abbr: 'ASW',
      templateId: frame.id,
      placements: [
        newPlacement('pdu1', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
        {
          ...newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      bomItems: { 'aec-800g': acmeAecSku.id },
    });

    const baselineMetrics = computeRackMetrics(lib, baseDesign);
    expect(baselineMetrics.typicalW).toBe(3360);
    expect(baselineMetrics.maxW).toBe(5760);
    expect(baselineMetrics.warnings).toEqual([]);
    expect(buildRackBom(lib, baseDesign).find((l) => l.key === 'portcable:aec-800g')).toMatchObject({
      qty: 16,
      unitW: 10,
      vendorModel: 'Acme ACME-AEC-800G',
    });

    const bulkRun: CableRun = {
      id: 'c-bulk-8',
      mediaId: 'aec-800g',
      itemId: acmeAecSku.id,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
      route: 'left',
      quantity: 8,
    };
    const wiredDesign: RackDesign = { ...baseDesign, cables: [bulkRun] };

    expect(designIssues(lib, wiredDesign).count).toBe(0);
    for (const pid of ['sw1', 'sw2']) {
      const p = wiredDesign.placements.find((x) => x.id === pid)!;
      const counts = portItemCounts(lib, osfpSwitch, p, wiredDesign);
      expect([...counts.cables.entries()]).toEqual([]);
      expect([...counts.cablePlugs.entries()]).toEqual([]);
      expect(activeCableW(lib, wiredDesign, osfpSwitch, p)).toBe(0);
      expect(unwiredPortCableLegs(lib, wiredDesign, pid, 'osfp/1')).toBeUndefined();
      expect(unwiredPortCableLegs(lib, wiredDesign, pid, 'osfp/8')).toBeUndefined();
    }

    const wiredMetrics = computeRackMetrics(lib, wiredDesign);
    expect(wiredMetrics.typicalW).toBe(3360);
    expect(wiredMetrics.maxW).toBe(5760);
    expect(wiredMetrics.cordTypicalW).toBe(3360);
    expect(wiredMetrics.cordMaxW).toBe(5760);
    expect(wiredMetrics.busbarTypicalW).toBe(0);
    expect(wiredMetrics.busbarMaxW).toBe(0);
    expect(wiredMetrics.warnings).toEqual([]);

    const wiredFlatBom = buildRackBom(lib, wiredDesign);
    expect(wiredFlatBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    const inRackLine = wiredFlatBom.find((l) => l.itemTypeId === 'aec-800g')!;
    expect(inRackLine).toMatchObject({
      item: '800G OSFP AEC 1 m',
      vendorModel: 'Acme ACME-AEC-800G',
      qty: 8,
      unitW: 20,
      itemFixed: true,
    });
    expect(lineTotalW(inRackLine)).toBe(160);
    expect(wiredFlatBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(3360);

    const wiredTree = buildRackBomTree(lib, wiredDesign)!;
    const frameNode = wiredTree.children.find((n) => n.key === 'frame')!;
    const swNode = frameNode.children.find((n) => n.line?.itemTypeId === osfpSwitch.id)!;
    expect(swNode.line).toMatchObject({ qty: 2, unitW: 1600 });
    expect(swNode.children).toEqual([]);
    const cablesNode = wiredTree.children.find((n) => n.key === 'cables')!;
    expect(cablesNode.children).toHaveLength(1);
    expect(cablesNode.children[0]!.line).toMatchObject({ item: '800G OSFP AEC 1 m', qty: 8, unitW: 20 });
    expect(treeLines(wiredTree).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(3360);

    const rackCsv = bomTreeToCsv(wiredTree);
    expect(rackCsv).toContain('2,800G OSFP AEC 1 m,Cable,Acme ACME-AEC-800G,8,,20,160,');
    expect(rackCsv).not.toContain('port-attached');

    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={wiredDesign} />);
    expect(rackSummaryHtml).toContain('3.36 kW');
    expect(rackSummaryHtml).toContain('5.76 kW');
    expect(rackSummaryHtml).toContain('800G OSFP AEC 1 m');
    expect(rackSummaryHtml).not.toContain('3.52 kW');

    const designs = (id: string) => (id === wiredDesign.id ? wiredDesign : undefined);
    const r1 = addRowAfter(newLayout('hall-1', 'Hall 1'));
    const layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id!, tile: 0 }], wiredDesign.id).layout;

    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.rackCount).toBe(1);
    expect(dcMetrics.typicalW).toBe(3360);
    expect(dcMetrics.maxW).toBe(5760);
    expect(dcMetrics.rows[0]?.typicalW).toBe(3360);
    expect(dcMetrics.warnings).toEqual([]);

    const dcGroups = buildDcBomGroups(lib, designs, layout);
    expect(dcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    expect(dcGroups.inRack.filter((l) => l.kind === 'cable')).toMatchObject([
      { item: '800G OSFP AEC 1 m', vendorModel: 'Acme ACME-AEC-800G', qty: 8, unitW: 20 },
    ]);

    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);
    expect(bomToCsv(dcBom)).not.toContain('port-attached');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcSummaryHtml).toContain('3.36 kW');
    expect(dcSummaryHtml).toContain('5.76 kW');
    expect(dcSummaryHtml).toContain('3.36 kW / 400.00 kW');

    const plan = computeFloorPlan(layout);
    const rowSvg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout,
          row: layout.colos[0]!.rows[0]!,
          rect: plan.rects.get(layout.colos[0]!.rows[0]!.id)!,
          powerW: dcMetrics.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(rowSvg).toContain('>3.36 kW<');
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain('Power 3.36 kW typ / 5.76 kW max');
  });

  it('conserves partial runs, mixed port-bound + Port: any runs, and reserves cross-rack-marked ports for DC Layout', () => {
    const lib = library({ devices: [osfpSwitch], racks: [frame], variants: [acmeAecSku] });

    const makeTwoSwitchDesign = (cables: CableRun[], crossPorts: number[] = []): RackDesign => {
      let d = rackDesign({
        id: 'd-mix',
        abbr: 'MIX',
        templateId: frame.id,
        placements: [
          {
            ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
            groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
          },
          {
            ...newPlacement('sw2', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
            groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
          },
        ],
        bomItems: { 'aec-800g': acmeAecSku.id },
      });
      if (crossPorts.length > 0) {
        d = {
          ...d,
          crossRack: toggleCrossRack(
            d,
            crossPorts.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
            lib,
          ).crossRack,
        };
      }
      return { ...d, cables };
    };

    const partial = makeTwoSwitchDesign([
      {
        id: 'c-3',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'sw2', portRef: '' }],
        route: 'left',
        quantity: 3,
      },
    ]);
    expect(computeRackMetrics(lib, partial).typicalW).toBe(3360);
    const partialBom = buildRackBom(lib, partial);
    expect(partialBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 10, unitW: 10 });
    expect(partialBom.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 3, unitW: 20 });

    const mixed = makeTwoSwitchDesign([
      {
        id: 'b1',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
        to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'b2',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
        to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'u6',
        mediaId: 'aec-800g',
        itemId: acmeAecSku.id,
        from: [{ placementId: 'sw1', portRef: '' }],
        to: [{ placementId: 'sw2', portRef: '' }],
        route: 'left',
        quantity: 6,
      },
    ]);
    expect(computeRackMetrics(lib, mixed).typicalW).toBe(3360);
    const mixedBom = buildRackBom(lib, mixed);
    expect(mixedBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
    expect(mixedBom.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 8, unitW: 20 });

    const crossIndices = [1, 2];
    const withCross = makeTwoSwitchDesign(
      [
        {
          id: 'u6',
          mediaId: 'aec-800g',
          itemId: acmeAecSku.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'sw2', portRef: '' }],
          route: 'left',
          quantity: 6,
        },
      ],
      crossIndices,
    );
    const sw1Wired = compatibleWiredLegsByPort(lib, withCross, 'sw1');
    for (let i = 1; i <= 2; i++) {
      expect(sw1Wired.get(`osfp/${i}`) ?? 0).toBe(0);
      expect(unwiredPortCableLegs(lib, withCross, 'sw1', `osfp/${i}`)?.unwiredPlugs).toBe(1);
    }
    for (let i = 3; i <= 8; i++) {
      expect(sw1Wired.get(`osfp/${i}`)).toBe(1);
    }

    const designs = (id: string) => (id === withCross.id ? withCross : undefined);
    const r1 = addRowAfter(newLayout('hall-cross', 'Hall Cross'));
    let layout = assignTiles(
      lib,
      designs,
      r1.layout,
      [
        { rowId: r1.id!, tile: 0 },
        { rowId: r1.id!, tile: 1 },
      ],
      withCross.id,
    ).layout;
    const [rackA, rackB] = layout.assignments;
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      crossIndices.map((i) => ({ assignmentId: rackA!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossIndices.map((i) => ({ assignmentId: rackB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aec-800g',
    );
    expect(planned.error).toBeUndefined();
    layout = { ...layout, crossCables: planned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };
    const xLen = crossPairLengths(lib, designs, layout).get(`${rackA!.id}|${rackB!.id}`)!;
    layout = { ...layout, bomItems: { [`aec-800g@${xLen}`]: acmeAecSku.id } };

    const dcBom = buildDcBom(lib, designs, layout);
    const dcGroups = buildDcBomGroups(lib, designs, layout);
    expect(dcGroups.inRack.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 4, unitW: 10 });
    expect(dcGroups.inRack.find((l) => l.key.startsWith('cable:aec-800g@1'))).toMatchObject({ qty: 12, unitW: 20 });
    expect(dcGroups.dc.crossRack).toMatchObject([{ qty: 2, unitW: 20 }]);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeDcMetrics(lib, designs, layout).typicalW);
  });

  it('handles forward and reversed breakout AEC busbar/cord splits, 2xDR4 dual-leg optics, Repeat > 1 stacks, and non-interfering cables', () => {
    const repeatableTray = device({
      id: 'gpu-tray-rep-osfp',
      category: 'server',
      power: { typicalW: 3000, maxW: 3600 },
      psus: undefined,
      repeatable: true,
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 2, speedGbps: 800, lanes: 8 })],
    });
    const busbarQsfp28Tray = device({
      id: 'gpu-tray-qsfp28-busbar',
      category: 'server',
      power: { typicalW: 3000, maxW: 3600 },
      psus: undefined,
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    });
    const lib = library({
      devices: [osfpSwitch, qsfpddSwitch, mgmtSwitch, fiberHousing, vPdu, repeatableTray, busbarQsfp28Tray],
      racks: [frame],
      cableMedia: [breakoutAec4x100],
      variants: [acmeAecSku],
    });

    const makeBreakoutRack = (reversed: boolean): RackDesign =>
      rackDesign({
        id: 'd-brk',
        templateId: frame.id,
        placements: [
          {
            ...newPlacement('gpu1', busbarQsfp28Tray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
            groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
          },
          {
            ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
            portSettings: {
              'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
              'qsfpdd/2': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
            },
          },
        ],
        cables: [
          {
            id: 'c-brk-2',
            mediaId: breakoutAec4x100.id,
            from: [{ placementId: reversed ? 'gpu1' : 'sw1', portRef: '' }],
            to: [{ placementId: reversed ? 'sw1' : 'gpu1', portRef: '' }],
            route: 'left',
            quantity: 2,
          },
        ],
      });

    for (const reversed of [false, true]) {
      const brk = makeBreakoutRack(reversed);
      expect(cableRunEndOrientation(lib, brk, brk.cables[0]!)).toEqual(
        reversed ? { fromSide: 'b', toSide: 'a' } : { fromSide: 'a', toSide: 'b' },
      );
      const brkBom = buildRackBom(lib, brk);
      expect(brkBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)).toBeUndefined();
      expect(brkBom.find((l) => l.itemTypeId === breakoutAec4x100.id)).toMatchObject({ qty: 2, unitW: 50 });
      const brkTree = buildRackBomTree(lib, brk)!;
      expect(brkTree.children.find((n) => n.key === 'port-cables')).toBeUndefined();
      expect(treeLines(brkTree).reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeRackMetrics(lib, brk).typicalW);

      const brkM = computeRackMetrics(lib, brk);
      expect(brkM.busbarTypicalW).toBe(busbarQsfp28Tray.power.typicalW + 80);
      expect(brkM.cordTypicalW).toBe(qsfpddSwitch.power.typicalW + 20);
      expect(brkM.typicalW).toBe(busbarQsfp28Tray.power.typicalW + qsfpddSwitch.power.typicalW + 100);
    }

    const dualLegRack = rackDesign({
      id: 'd-2xdr4',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4', cableId: 'mpo12-smf' } },
        },
        newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-16-mpo12',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 16,
        },
      ],
    });
    const dualLegBom = buildRackBom(lib, dualLegRack);
    expect(dualLegBom.find((l) => l.key === 'portcable:mpo12-smf')).toBeUndefined();
    expect(dualLegBom.find((l) => l.itemTypeId === 'mpo12-smf')).toMatchObject({ qty: 16 });

    const repRack = rackDesign({
      id: 'd-rep',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          repeat: 3,
          groupSettings: { be: { reach: 'AEC', cableId: 'aec-800g' } },
        },
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      bomItems: { 'aec-800g': acmeAecSku.id },
      cables: [
        {
          id: 'c-rep-6',
          mediaId: 'aec-800g',
          itemId: acmeAecSku.id,
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 6,
        },
      ],
    });
    const repBom = buildRackBom(lib, repRack);
    expect(repBom.find((l) => l.key === 'portcable:aec-800g')).toMatchObject({ qty: 2, unitW: 10 });
    expect(repBom.find((l) => l.key.startsWith('cable:aec-800g@'))).toMatchObject({ qty: 6, unitW: 20 });
    expect(computeRackMetrics(lib, repRack).typicalW).toBe(
      3 * repeatableTray.power.typicalW + osfpSwitch.power.typicalW + 2 * 10 + 6 * 20,
    );

    const nonInterfering = rackDesign({
      id: 'd-non',
      templateId: frame.id,
      placements: [
        newPlacement('pdu1', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('mgmt1', mgmtSwitch.id, 'MGMT1', { kind: 'rack', position: 42, face: 'front' }),
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      cables: [
        {
          id: 'pwr',
          mediaId: 'power-c19-c20',
          from: [{ placementId: 'pdu1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 2,
        },
        {
          id: 'rj45',
          mediaId: 'cat6a',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'mgmt1', portRef: '' }],
          route: 'right',
          quantity: 1,
        },
      ],
    });
    expect(buildRackBom(lib, nonInterfering).find((l) => l.key === 'portcable:aec-800g')?.qty).toBe(8);
  });

  it('counts two MPO-12 trunks per port for a 2xDR4 module in portItemCounts', () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 8,
          speedGbps: 800,
          lanes: 8,
          heatSink: 'IHS',
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [sw] });
    const placement = {
      ...newPlacement('p', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      breakoutProfileId: 'all-2x400g',
      groupSettings: { osfp: { cableId: 'mpo12-smf' } },
    };
    const counts = portItemCounts(lib, sw, placement);
    expect(counts.optics.get('osfp-800g-2xdr4-ihs')).toBe(8);
    expect(counts.cables.get('mpo12-smf')).toBe(16);
  });
});
