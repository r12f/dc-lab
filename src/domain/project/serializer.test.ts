import { describe, expect, it } from 'vitest';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import { findProfile } from '../device/breakout';
import { withPassThrough } from '../device/ports';
import { crossPairLengths, estimateRackPairLengthM } from '../layout/cross-cables';
import { computeFacilityLoads } from '../layout/facility-load';
import { newAisle } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { LAYOUT_SCHEMA, type Colo } from '../layout/types';
import type { PropertyDef } from '../properties/types';
import { footprintTiles } from '../rack/side-elements';
import { topologyBom } from '../topo/bom';
import { parseVirtual } from '../topo/virtual';
import {
  normalizeProject,
  normalizeProjectWithReport,
  parseOpenedFile,
  parseProjectFile,
  serializeDevice,
  serializeProject,
} from './serializer';
import type { Project } from './types';

describe('project serializer migrations', () => {
  it('normalizes legacy aisleId tray references to overId', () => {
    const p = normalizeProject({
      layouts: [
        {
          id: 'l',
          name: 'L',
          room: { widthMm: 20000, depthMm: 16000 },
          whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
          rows: [],
          facilities: [],
          doors: [],
          assignments: [],
          aisles: [newAisle('a')],
          sequence: ['a'],
          trays: [{ id: 't', kind: 'data', aisleId: 'a', widthMm: 600 }],
        },
      ],
    });
    expect(p.layouts[0]!.colos[0]!.trays[0]).toEqual({ id: 't', kind: 'data', overId: 'a', widthMm: 600 });
  });

  it('migrates layout@1 to single-colo layout@2 with identical geometry, metrics, BOM, cable lengths, and byte-stable round-trip', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42, widthMm: 600, depthMm: 1200, heightMm: 2000 });
    const sw = device({
      id: 'sw-osfp',
      name: 'OSFP Switch',
      category: 'switch',
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const srv = device({
      id: 'srv-osfp',
      name: 'Compute Node',
      category: 'server',
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const floorPdu = device({
      id: 'dc-pdu-floor',
      name: 'DC Floor PDU',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const setupLib = library({ devices: [sw, srv, floorPdu], racks: [frame] });

    let swRack = rackDesign({
      id: 'net-rack',
      name: 'Net Rack',
      templateId: frame.id,
      abbr: 'NET',
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        {
          ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
          groupSettings: { be: { mode: '1x800G', reach: 'DAC', cableId: 'dac-800g' } },
        },
      ],
      cables: [
        {
          id: 'c-inrack',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: 'be/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/3' }],
          route: 'left',
          quantity: 1,
        },
      ],
    });
    swRack = {
      ...swRack,
      crossRack: toggleCrossRack(
        swRack,
        [
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
        ],
        setupLib,
      ).crossRack,
    };

    const customPduVariant = {
      id: 'dc-pdu-acme',
      target: 'device' as const,
      itemId: floorPdu.id,
      vendor: 'Acme',
      model: 'PDU-500',
    };

    const legacyLayoutV1 = {
      schema: 'dc-lab/layout@1',
      id: 'legacy-dc',
      name: 'Legacy Hall',
      viewRotation: 90,
      room: { widthMm: 22000, depthMm: 18000 },
      whitespace: { x: 3000, y: 2000, widthMm: 15000, depthMm: 14000 },
      rows: [
        { id: 'r1', name: 'R01', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'west' },
        { id: 'r2', name: 'R02', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' },
      ],
      aisles: [
        { id: 'h1', kind: 'hot', widthMm: 1200 },
        { id: 'x1', kind: 'cold', widthMm: 1800, cross: true },
      ],
      sequence: ['r1', 'h1', 'r2', 'x1'],
      trays: [
        { id: 't1', kind: 'data', overId: 'h1', widthMm: 600 },
        { id: 'ft1', kind: 'data', widthMm: 300, floating: true, fromId: 'r1', toId: 'r2', y: 4000 },
      ],
      facilities: [
        {
          id: 'pdu-1',
          kind: 'pdu',
          name: 'PDU 1',
          x: 500,
          y: 500,
          widthMm: 1200,
          depthMm: 800,
          deviceId: floorPdu.id,
          rowIds: ['r1', 'r2'],
        },
        {
          id: 'crah-1',
          kind: 'cooling',
          name: 'CRAH 1',
          x: 500,
          y: 2000,
          widthMm: 2400,
          depthMm: 900,
          capacityKw: 250,
          aisleIds: ['h1'],
        },
      ],
      doors: [
        { id: 'door-1', name: 'Entry', kind: 'entry', open: 'in', wall: 'south', offsetMm: 9400, widthMm: 1200 },
      ],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: swRack.id, label: 'R01-01' },
        { id: 'a2', rowId: 'r2', startTile: 2, designId: swRack.id, label: 'R02-03' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
      bomItems: { [floorPdu.id]: customPduVariant.id },
      bomSiAdjustable: { [floorPdu.id]: true },
    };

    const rawProjectV1 = {
      schema: 'dc-lab/project@1',
      name: 'Legacy Project',
      devices: [sw, srv, floorPdu],
      racks: [frame],
      optics: [],
      cableMedia: [],
      variants: [customPduVariant],
      rackDesigns: [swRack],
      layouts: [legacyLayoutV1],
      topologies: [],
      hiddenBuiltins: [],
      propertyDefs: [],
      builtinProperties: {},
    };

    const migratedProject = parseProjectFile(JSON.stringify(rawProjectV1));
    const migratedLayout = migratedProject.layouts[0]!;

    expect(migratedLayout.schema).toBe(LAYOUT_SCHEMA);
    expect(migratedLayout.colos).toHaveLength(1);
    const c01 = migratedLayout.colos[0]!;
    expect(c01).toMatchObject({
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: legacyLayoutV1.room,
      whitespace: legacyLayoutV1.whitespace,
      sequence: legacyLayoutV1.sequence,
    });
    expect(c01.powerBudgetKw).toBeUndefined();
    expect('powerBudgetKw' in c01).toBe(false);
    expect(c01.rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(c01.aisles.map((a) => a.id)).toEqual(['h1', 'x1']);
    expect(c01.trays.map((t) => t.id)).toEqual(['t1', 'ft1']);
    expect(c01.facilities.map((f) => f.id)).toEqual(['pdu-1', 'crah-1']);
    expect(c01.doors.map((d) => d.id)).toEqual(['door-1']);
    expect(migratedLayout.assignments.map((a) => [a.id, a.label])).toEqual([
      ['a1', 'R01-01'],
      ['a2', 'R02-03'],
    ]);
    expect(migratedLayout.crossCables).toEqual(legacyLayoutV1.crossCables);
    expect(migratedLayout.bomItems).toEqual(legacyLayoutV1.bomItems);
    expect(migratedLayout.bomSiAdjustable).toEqual(legacyLayoutV1.bomSiAdjustable);

    const lib = library(migratedProject);
    const designs = (id: string) => migratedProject.rackDesigns.find((d) => d.id === id);
    const directRoomColo: Colo = {
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: legacyLayoutV1.room,
      whitespace: legacyLayoutV1.whitespace,
      rows: legacyLayoutV1.rows as Colo['rows'],
      aisles: legacyLayoutV1.aisles as Colo['aisles'],
      sequence: legacyLayoutV1.sequence,
      trays: legacyLayoutV1.trays as Colo['trays'],
      facilities: legacyLayoutV1.facilities as Colo['facilities'],
      doors: legacyLayoutV1.doors as Colo['doors'],
    };
    const planFromLayout = computeFloorPlan(migratedLayout);
    expect(planFromLayout).toEqual(computeFloorPlan(directRoomColo));

    const cableLen = estimateRackPairLengthM(lib, designs, migratedLayout, 'a1', 'a2');
    expect(cableLen).toBe(7.5);
    expect(crossPairLengths(lib, designs, migratedLayout).get('a1|a2')).toBe(7.5);

    const metrics = computeDcMetrics(lib, designs, migratedLayout);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBe(2);
    expect(metrics.colos).toMatchObject([
      {
        coloId: 'colo-1',
        name: 'C01',
        rackCount: 2,
        tilesUsed: 2,
        totalTiles: 20,
        typicalW: metrics.rows[0]!.typicalW + metrics.rows[1]!.typicalW,
      },
    ]);
    expect(metrics.colos[0]!.budgetW).toBeUndefined();
    expect(metrics.colos[0]!.maxW).toBeGreaterThan(0);
    expect(computeFacilityLoads(lib, designs, migratedLayout).warnings).toEqual([]);

    const bomBeforeSave = buildDcBom(lib, designs, migratedLayout);
    expect(bomBeforeSave.find((l) => l.itemTypeId === floorPdu.id)?.vendorModel).toBe('Acme PDU-500');
    expect(bomBeforeSave.find((l) => l.itemTypeId === floorPdu.id)?.siAdjustable).toBe(true);
    expect(bomBeforeSave.find((l) => l.notes.includes('cross-rack'))).toMatchObject({
      itemTypeId: 'aoc-800g',
      qty: 1,
      lengthM: 7.5,
    });

    const savedJson1 = serializeProject(migratedProject);
    expect(JSON.parse(savedJson1).layouts[0].schema).toBe('dc-lab/layout@2');
    expect('rows' in JSON.parse(savedJson1).layouts[0]).toBe(false);
    const reloadedProject = parseProjectFile(savedJson1);
    expect(serializeProject(reloadedProject)).toBe(savedJson1);
    expect(computeFloorPlan(reloadedProject.layouts[0]!)).toEqual(planFromLayout);
    expect(computeDcMetrics(lib, designs, reloadedProject.layouts[0]!)).toEqual(metrics);
    expect(buildDcBom(lib, designs, reloadedProject.layouts[0]!)).toEqual(bomBeforeSave);

    const standaloneV1 = JSON.stringify(legacyLayoutV1);
    const openedStandalone = parseOpenedFile(standaloneV1);
    expect(openedStandalone.kind).toBe('item');
    expect(openedStandalone.openedEntity).toEqual({ tab: 'layout', selectionId: 'legacy-dc' });
    const standaloneJson1 = JSON.stringify({ ...openedStandalone.project.layouts[0]!, schema: LAYOUT_SCHEMA }, null, 2);
    const reopened = parseOpenedFile(standaloneJson1);
    expect(reopened.kind).toBe('item');
    expect(reopened.openedEntity).toEqual({ tab: 'layout', selectionId: 'legacy-dc' });
    expect(JSON.stringify({ ...reopened.project.layouts[0]!, schema: LAYOUT_SCHEMA }, null, 2)).toBe(standaloneJson1);
  });
});

describe('project serializer normalization', () => {
  it('normalizes legacy single cable endpoints into endpoint arrays', () => {
    const proj = normalizeProject({
      rackDesigns: [
        {
          id: 'd',
          placements: [],
          cables: [{ id: 'c', from: { placementId: 'a', portRef: '' }, to: { placementId: 'b', portRef: '' } }],
        },
      ],
    });
    expect(proj.rackDesigns[0]!.cables[0]!.from).toEqual([{ placementId: 'a', portRef: '' }]);
    expect(proj.rackDesigns[0]!.cables[0]!.to).toEqual([{ placementId: 'b', portRef: '' }]);
  });

  it('migrates legacy DAC optic pins to reach DAC with the matching cable id', () => {
    const proj = normalizeProject({
      rackDesigns: [
        {
          id: 'd',
          name: 'D',
          templateId: 'rack-1',
          cables: [],
          placements: [
            {
              id: 's',
              deviceId: 'sw-osfp',
              label: 'SW1',
              mount: { kind: 'rack', position: 1, face: 'front' },
              portSettings: { 'osfp/1': { opticId: 'osfp-800g-dac' } },
              groupSettings: {},
            },
          ],
        },
      ],
    });
    expect(proj.rackDesigns[0]!.placements[0]!.portSettings['osfp/1']).toEqual({
      reach: 'DAC',
      cableId: 'dac-800g',
    });
  });

  it('adds a Default breakout profile on load when a device lacks one', () => {
    const proj = normalizeProject({
      devices: [{ id: 'x', ports: [], breakoutProfiles: [{ id: 'a', groupDefaults: {}, overrides: {} }] }],
    });
    expect(proj.devices[0]!.defaultProfileId).toBe('default');
    expect(proj.devices[0]!.breakoutProfiles.map((b) => b.id)).toEqual(['a', 'default']);
  });

  it('derives missing rack design abbreviations on load', () => {
    const proj = normalizeProject({
      rackDesigns: [{ id: 'd', name: 'Storage Rack', templateId: 'x', placements: [], cables: [] }],
    });
    expect(proj.rackDesigns[0]!.abbr).toBe('STOR');
  });

  it('migrates legacy fixed-size fillers to repeatable items and removes obsolete hidden builtins', () => {
    const proj = normalizeProject({
      schema: 'dc-lab/project@1',
      hiddenBuiltins: ['reserved-1ru', 'reserved-2ru'],
      rackDesigns: [
        {
          id: 'd',
          placements: [
            {
              id: 'a',
              deviceId: 'reserved-4ru',
              label: 'RSV1',
              mount: { kind: 'rack', position: 1, face: 'front' },
              portSettings: {},
              groupSettings: {},
            },
            {
              id: 'b',
              deviceId: 'stiffener-1ou',
              label: 'STF1',
              mount: { kind: 'rack', position: 9, face: 'front' },
              portSettings: {},
              groupSettings: {},
            },
          ],
        },
      ],
    });
    expect(proj.rackDesigns[0]!.placements.map((x) => [x.deviceId, x.repeat])).toEqual([
      ['reserved', 4],
      ['stiffener', undefined],
    ]);
    expect(proj.hiddenBuiltins).toEqual([]);
  });

  it('migrates legacy device resizable to repeatable and placement units to repeat', () => {
    const proj = normalizeProject({
      schema: 'dc-lab/project@1',
      devices: [{ id: 'x', name: 'X', category: 'switch', height: { units: 1, system: 'RU' }, ports: [], resizable: true }],
      rackDesigns: [
        {
          id: 'd',
          templateId: 'rack-1',
          placements: [
            {
              id: 'a',
              deviceId: 'blanking-panel',
              label: 'BP1',
              units: 3,
              mount: { kind: 'rack', position: 1, face: 'front' },
              portSettings: {},
              groupSettings: {},
            },
          ],
        },
      ],
    });
    expect(proj.devices[0]!.repeatable).toBe(true);
    expect(proj.rackDesigns[0]!.placements[0]!.repeat).toBe(3);
  });

  it('drops stored footprintTiles from loaded rack templates', () => {
    const proj = normalizeProject({
      racks: [{ ...rackFrame({ id: 'x' }), footprintTiles: { wide: 3, deep: 2 } }],
    });
    expect(proj.racks[0]).not.toHaveProperty('footprintTiles');
  });
});

describe('normalizeProject legacy migrations', () => {
  it('migrates legacy connector and breakout fields on cable media to ends and mapping', () => {
    const normalized = normalizeProject({
      cableMedia: [
        { id: 'x', type: 'fiber-sm', connector: 'MPO-12', fiberCount: 8, breakout: { count: 4, connector: 'LC' }, color: '#fff' },
        { id: 'y', type: 'fiber-sm', connector: 'LC', color: '#fff' },
      ],
    });
    expect(normalized.cableMedia[0]).toMatchObject({
      mapping: 'straight',
      ends: { a: { count: 1, connector: 'MPO-12', fibers: 8 }, b: { count: 4, connector: 'LC', fibers: 2 } },
    });
    expect(normalized.cableMedia[1]!.ends).toEqual({
      a: { count: 1, connector: 'LC' },
      b: { count: 1, connector: 'LC' },
    });
  });

  it('defaults missing cable run route to left and initializes empty endpoints', () => {
    const normalized = normalizeProject({
      rackDesigns: [{ id: 'd', placements: [], cables: [{ id: 'c', lengthM: 3 }] }],
    });
    expect(normalized.rackDesigns[0]!.cables[0]).toMatchObject({ route: 'left', lengthM: 3, from: [], to: [] });
  });

  it('strips legacy cableId fields from loaded device breakout profiles', () => {
    const normalized = normalizeProject({
      devices: [
        {
          id: 'd',
          ports: [],
          breakoutProfiles: [{ id: 'a', groupDefaults: { g: { mode: '1x800G', cableId: 'x' } }, overrides: {} }],
        },
      ],
    });
    expect(normalized.devices[0]!.breakoutProfiles[0]!.groupDefaults.g).toEqual({ mode: '1x800G' });
  });
});

describe('legacy layout migration', () => {
  it('converts free positions to rack area and sequence and attaches trays to the nearest aisle', () => {
    const p = normalizeProject({
      layouts: [
        {
          id: 'l',
          room: { widthMm: 20000, depthMm: 16000 },
          rows: [
            { id: 'r2', x: 4800, y: 1200, tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west' },
            { id: 'r1', x: 1200, y: 1200, tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east' },
          ],
          aisles: [{ id: 'a', kind: 'cold', x: 2400, y: 1200, widthMm: 1200, depthMm: 12000 }],
          trays: [{ id: 't', kind: 'data', x: 2600, y: 1200, widthMm: 300, depthMm: 12000 }],
          assignments: [],
        },
      ],
    });
    const c = p.layouts[0]!.colos[0]!;
    expect(c.sequence).toEqual(['r1', 'a', 'r2']);
    expect(c.whitespace).toEqual({ x: 1200, y: 1200, widthMm: 4800, depthMm: 12000 });
    expect(c.trays[0]).toEqual({ id: 't', kind: 'data', overId: 'a', widthMm: 300 });
    expect(c.rows[0]).not.toHaveProperty('x');
    expect(c.facilities).toEqual([]);
  });

  it('rotates legacy horizontal layouts before converting to sequence', () => {
    const p = normalizeProject({
      layouts: [
        {
          id: 'l',
          room: { widthMm: 20000, depthMm: 12000 },
          rows: [{ id: 'r', x: 1200, y: 3000, frontFacing: 'south', tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200 }],
          aisles: [{ id: 'a', x: 1200, y: 1800, widthMm: 12000, depthMm: 1200 }],
          trays: [],
          assignments: [],
        },
      ],
    });
    const c = p.layouts[0]!.colos[0]!;
    expect(c.room).toEqual({ widthMm: 12000, depthMm: 20000 });
    expect(c.sequence).toEqual(['a', 'r']);
    expect(c.rows[0]!.frontFacing).toBe('east');
  });

  it('converts legacy kW feeds into PDU rowIds and strips the feeds field', () => {
    const p = normalizeProject({
      layouts: [
        {
          id: 'l',
          name: 'L',
          rows: [],
          aisles: [],
          sequence: [],
          trays: [],
          assignments: [],
          facilities: [{ id: 'p', kind: 'pdu', name: 'P', x: 0, y: 0, widthMm: 1, depthMm: 1 }],
          feeds: [{ id: 'f', facilityId: 'p', rowId: 'r1', kw: 100 }],
          room: { widthMm: 1, depthMm: 1 },
          whitespace: { x: 0, y: 0, widthMm: 1, depthMm: 1 },
        },
      ],
    });
    expect(p.layouts[0]!.colos[0]!.facilities[0]!.rowIds).toEqual(['r1']);
    expect('feeds' in p.layouts[0]!).toBe(false);
  });

  it('defaults doors to an empty list on legacy layouts without a doors property', () => {
    const p = normalizeProject({
      layouts: [
        {
          id: 'x',
          name: 'X',
          rows: [],
          aisles: [],
          sequence: [],
          trays: [],
          assignments: [],
          facilities: [],
          room: { widthMm: 1, depthMm: 1 },
          whitespace: { x: 0, y: 0, widthMm: 1, depthMm: 1 },
        },
      ],
    });
    expect(p.layouts[0]!.colos[0]!.doors).toEqual([]);
  });
});

describe('passThroughOf stripping on serializeDevice and serializeProject', () => {
  it('omits runtime-derived passThroughOf twin groups from serialized devices and projects', () => {
    const panel = device({
      id: 'pt-panel',
      category: 'patch-panel',
      ports: [1, 2, 3, 4].map((n) =>
        portGroup({
          id: `fm${n}`,
          label: `M${n}`,
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          passThrough: { rearId: `rm${n}`, rearLabel: `Rear M${n}`, rearCableGender: 'female' },
        }),
      ),
    });
    const lib = library({ devices: [panel] });
    const resolved = lib.devices.get('pt-panel')!;
    expect(resolved.ports.some((g) => Boolean(g.passThroughOf))).toBe(true);

    const parsedDevice = JSON.parse(serializeDevice(resolved)) as {
      schema: string;
      ports: { id: string; passThroughOf?: string }[];
    };
    expect(Object.keys(parsedDevice)[0]).toBe('schema');
    expect(parsedDevice.ports.some((g) => Boolean(g.passThroughOf))).toBe(false);
    expect(parsedDevice.ports).toHaveLength(4);

    const projJson = JSON.parse(serializeProject(project({ devices: [withPassThrough(panel)] }))) as Project;
    expect(projJson.devices[0]!.ports.map((p) => p.id)).toEqual(['fm1', 'fm2', 'fm3', 'fm4']);
  });
});

describe('legacy schema, catalog, and profile migrations', () => {
  it('clears hidden built-in ids from older project versions on load', () => {
    const p = normalizeProject({
      schema: 'dc-lab/project@1',
      hiddenBuiltins: ['network-42ru-600', 'sw-legacy'],
    });
    expect(p.hiddenBuiltins).toEqual([]);
  });

  it('upgrades string profile settings, legacy port roles, and placement configs', () => {
    const p = normalizeProject({
      schema: 'dc-lab/project@1',
      devices: [
        {
          id: 'x',
          ports: [{ id: 'mgmt', label: 'MGMT', connector: 'RJ45' }],
          breakoutProfiles: [{ id: 'a', groupDefaults: { g: '2x400G' }, overrides: { 'g/1': '4x200G' } }],
        },
      ],
      rackDesigns: [
        {
          id: 'd',
          placements: [{ id: 'p', portConfig: { 'g/1': { breakout: '2x400G', opticId: 'o' } }, groupOptics: { g: 'o2' } }],
        },
      ],
    });
    expect(p.devices[0]!.ports[0]!.role).toBe('mgmt');
    expect(p.devices[0]!.breakoutProfiles[0]!.groupDefaults.g).toEqual({ mode: '2x400G' });
    expect(p.rackDesigns[0]!.placements[0]!.portSettings['g/1']).toEqual({ mode: '2x400G', opticId: 'o' });
    expect(p.rackDesigns[0]!.placements[0]!.groupSettings.g).toEqual({ opticId: 'o2' });
    expect(p.hiddenBuiltins).toEqual([]);
  });

  it('moves project DAC and AOC optics into cableMedia and re-points port and group settings', () => {
    const p = normalizeProject({
      schema: 'dc-lab/project@1',
      optics: [
        {
          id: 'my-dac',
          name: 'My DAC',
          packaging: 'module',
          formFactor: 'OSFP',
          speedGbps: 800,
          reach: 'DAC',
          fiberConnector: '',
          reachM: 2,
          powerW: 0,
        },
        {
          id: 'my-aoc',
          name: 'My AOC',
          packaging: 'module',
          formFactor: 'QSFP-DD',
          speedGbps: 400,
          reach: 'AOC',
          fiberConnector: '',
          reachM: 30,
          powerW: 6,
        },
        {
          id: 'dr8',
          name: 'DR8',
          packaging: 'module',
          formFactor: 'OSFP',
          speedGbps: 800,
          reach: 'DR8',
          fiberConnector: 'MPO-16',
          reachM: 500,
          powerW: 15,
        },
      ],
      rackDesigns: [
        {
          id: 'd',
          placements: [
            {
              id: 'p',
              portSettings: { 'g/1': { mode: '1x800G', opticId: 'my-dac' } },
              groupSettings: { g: { opticId: 'my-aoc' } },
            },
          ],
        },
      ],
    });
    expect(p.optics.map((o) => o.id)).toEqual(['dr8']);
    const dac = p.cableMedia.find((c) => c.id === 'my-dac')!;
    expect(dac.type).toBe('copper-dac');
    expect(dac.ends.a.connector).toBe('OSFP');
    expect(dac.speedGbps).toBe(800);
    expect(p.cableMedia.find((c) => c.id === 'my-aoc')).toMatchObject({ type: 'aoc', powerWPerEnd: 6 });
    expect(p.rackDesigns[0]!.placements[0]!.portSettings['g/1']).toEqual({
      mode: '1x800G',
      reach: 'DAC',
      cableId: 'my-dac',
    });
    expect(p.rackDesigns[0]!.placements[0]!.groupSettings.g).toEqual({ reach: 'AOC', cableId: 'my-aoc' });
  });

  it('migrates legacy pool-level cable definitions in topology source onto links and collapses plain pools', () => {
    const legacySource = `topology: legacy
version: 1
device_set_groups:
  s:
    role: server
    count: 4
    ports:
      nic: { ports: "fe{1-2}", optic: qsfp112-400g-dr4, cable: mpo12-smf }
      dac_p:
        ports: p{1-2}
        cable: dac-800g
  t:
    role: tor
    count: 2
    ports:
      down: { ports: "etp{1-4}", optic: osfp-800g-2xdr4-ihs, cable: mpo12-smf }
      dac_q: { ports: "etp{5-8}" }
      conflict_a: { ports: "etp9", cable: dac-800g }
  u:
    role: peer
    count: 1
    ports:
      conflict_b: { ports: "etp{1-2}", cable: aoc-800g }
topo:
  - name: s-t
    from: { group: s, ports: nic }
    to:   { group: t, ports: down }
    pattern: { type: mesh, per_pair: 1 }
  - { name: one-sided, from: { group: s, ports: dac_p }, to: { group: t, ports: dac_q }, pattern: { type: mesh, per_pair: 1 } }
  - { name: conflicting, from: { group: t, ports: conflict_a }, to: { group: u, ports: conflict_b }, pattern: { type: mesh, per_pair: 1 } }
`;
    const p = normalizeProject({
      schema: 'dc-lab/project@1',
      topologies: [{ id: 't1', name: 'Legacy', source: legacySource }],
    });
    const migrated = p.topologies[0]!.source;
    const v = parseVirtual(migrated);
    expect(v.problems).toEqual([]);
    expect(v.links.map((l) => [l.name, l.cable])).toEqual([
      ['s-t', 'mpo12-smf'],
      ['one-sided', 'dac-800g'],
      ['conflicting', undefined],
    ]);
    expect(migrated).toContain('dac_p: p{1-2}');
    expect(migrated).toContain('conflict_a: etp9');
    expect(migrated).toContain('nic: { ports: "fe{1-2}", optic: qsfp112-400g-dr4 }');
  });

  it('merges legacy builtinProfiles into matching project devices and reports dropped ids', () => {
    const sw = device({
      id: 'sw-qsfpdd',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const { project, migration } = normalizeProjectWithReport({
      devices: [sw],
      builtinProfiles: {
        [sw.id]: {
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'p4', name: '4x100G', groupDefaults: { qsfpdd: { mode: '4x100G' } }, overrides: {} },
          ],
          defaultProfileId: 'p4',
        },
        'missing-device': {
          breakoutProfiles: [{ id: 'a', name: 'A', groupDefaults: {}, overrides: {} }],
          defaultProfileId: 'a',
        },
      },
    });
    expect(project.builtinProfiles).toEqual({});
    expect(migration.mergedProfileDeviceIds).toEqual([sw.id]);
    expect(migration.droppedProfileDeviceIds).toEqual(['missing-device']);
    const migrated = project.devices.find((x) => x.id === sw.id)!;
    expect(migrated.breakoutProfiles.map((p) => p.id)).toEqual(['default', 'p4']);
    expect(findProfile(migrated)?.id).toBe('p4');
    expect(normalizeProject({}).builtinProfiles).toEqual({});
  });

  it('migrates legacy DR reach to DR1 while preserving PSM4', () => {
    const p = normalizeProject({
      rackDesigns: [
        {
          id: 'd',
          name: 'D',
          templateId: 'x',
          placements: [
            {
              id: 'p',
              deviceId: 'sw-qsfp28',
              label: 'S',
              mount: { kind: 'rack', position: 1, face: 'front' },
              portSettings: { 'qsfp28/1': { reach: 'DR' } },
              groupSettings: { qsfp28: { reach: 'PSM4' } },
            },
          ],
          cables: [],
        },
      ],
    });
    const pl = p.rackDesigns[0]!.placements[0]!;
    expect([pl.portSettings['qsfp28/1']!.reach, pl.groupSettings.qsfp28!.reach]).toEqual(['DR1', 'PSM4']);
  });

  it('migrates legacy 48RU 800 mm templates to 600 mm and sidepod mounts to the sidepods template', () => {
    const widthMigrated = normalizeProject({
      rackDesigns: [{ id: 'd', name: 'D', templateId: 'network-48ru-800', placements: [], cables: [] }],
    });
    expect(widthMigrated.rackDesigns[0]!.templateId).toBe('network-48ru-600');

    const pl = (id: string, elementId: string) => ({
      id,
      deviceId: 'x',
      label: id,
      mount: { kind: 'side', elementId, slot: 1 },
      portSettings: {},
      groupSettings: {},
    });
    const sidepodMigrated = normalizeProject({
      rackDesigns: [
        { id: 'a', name: 'A', templateId: 'network-42ru-600', placements: [pl('s', 'sidepod-l')], cables: [] },
        { id: 'b', name: 'B', templateId: 'network-48ru-600', placements: [pl('p', 'pdu-bay-l')], cables: [] },
      ],
    });
    expect(sidepodMigrated.rackDesigns.map((d) => d.templateId)).toEqual([
      'network-42ru-600-sidepods',
      'network-48ru-600',
    ]);
  });

  it('migrates placement variantId, variant isDefault, and device vendor/model/properties to generic items', () => {
    const acme = {
      id: 'a1',
      name: 'Acme X',
      target: 'device' as const,
      itemId: 'sw-osfp',
      vendor: 'Acme',
      model: 'SW-6400',
      properties: { lead: 12 },
    };
    const p1 = normalizeProject({
      variants: [
        acme,
        { id: 'o1', name: 'o', target: 'optic', itemId: 'osfp-800g-2xdr4', vendor: 'V', model: 'O', isDefault: true },
      ],
      rackDesigns: [
        {
          id: 'd',
          name: 'D',
          templateId: 'network-42ru-600',
          cables: [],
          placements: [
            { ...newPlacement('p1', 'sw-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }), variantId: 'a1' },
          ],
        },
      ],
    });
    expect(p1.rackDesigns[0]!.bomItems).toEqual({ 'osfp-800g-2xdr4': 'o1', 'sw-osfp': 'a1' });
    expect(p1.rackDesigns[0]!.placements[0]).not.toHaveProperty('variantId');
    expect(p1.variants.find((v) => v.id === 'o1')).not.toHaveProperty('isDefault');

    const p2 = normalizeProject({
      devices: [
        { id: 'my-sw', name: 'My SW', vendor: 'Acme', model: 'X1', properties: { lead: 4 }, ports: [], breakoutProfiles: [] },
      ],
    });
    expect(p2.devices[0]).not.toHaveProperty('vendor');
    expect(p2.variants).toEqual([
      { id: 'my-sw--generic', name: 'X1', target: 'device', itemId: 'my-sw', vendor: 'Acme', model: 'X1', properties: { lead: 4 } },
    ]);
    const lib = library(p2);
    expect(lib.variants.of('my-sw')).toHaveLength(1);
    expect(lib.variants.defaultOf('my-sw')?.vendor).toBe('Acme');
  });

  it('migrates legacy optic packaging, connector/media fields, QSFP-DD800 ids, and preserves custom property definitions', () => {
    const legacyOptic = normalizeProject({
      optics: [{ id: 'o', formFactor: 'OSFP', reach: 'DR8', speedGbps: 800 }],
    });
    expect(legacyOptic.optics[0]!.packaging).toBe('module');

    const legacyPortAndOptic = normalizeProject({
      devices: [{ id: 'x', ports: [{ id: 'q', label: 'Q', connector: 'QSFP28' }], breakoutProfiles: [] }],
      optics: [{ id: 'o', connector: 'OSFP', media: '2xDR4', speedGbps: 800 }],
    });
    expect(legacyPortAndOptic.devices[0]!.ports[0]!.formFactor).toBe('QSFP28');
    expect(legacyPortAndOptic.optics[0]).toMatchObject({
      formFactor: 'OSFP',
      reach: '2xDR4',
      fiberConnector: '2x MPO-12',
    });

    const qdd800 = normalizeProject({
      devices: [
        { id: 'x', ports: [{ id: 'q', label: 'QSFP-DD800', formFactor: 'QSFP-DD800', role: 'data' }], breakoutProfiles: [] },
        { id: 'switch-32x800g-qsfpdd', name: '32x800G', ports: [], breakoutProfiles: [] },
      ],
      optics: [{ id: 'o', formFactor: 'QSFP-DD800', packaging: 'module' }],
      rackDesigns: [{ id: 'd', placements: [{ id: 'p', deviceId: 'switch-32x800g-qsfpdd800' }], cables: [] }],
      hiddenBuiltins: ['switch-32x800g-qsfpdd800'],
      builtinProperties: { 'switch-32x800g-qsfpdd800': { a: 1 }, 'network-48ru-800': { b: 2 } },
    });
    expect(qdd800.devices[0]!.ports[0]).toMatchObject({ formFactor: 'QSFP-DD', label: 'QSFP-DD' });
    expect(qdd800.optics[0]!.formFactor).toBe('QSFP-DD');
    expect(qdd800.rackDesigns[0]!.placements[0]!.deviceId).toBe('switch-32x800g-qsfpdd');
    expect(qdd800.hiddenBuiltins).toEqual([]);
    expect(qdd800.builtinProperties).toEqual({ 'network-48ru-600': { b: 2 } });
    expect(qdd800.variants.find((v) => v.id === 'switch-32x800g-qsfpdd--generic')?.properties).toEqual({ a: 1 });

    const site: PropertyDef = { id: 'site', name: 'Site', appliesTo: ['rack'], type: 'select', options: ['A', 'B'], showInBom: true };
    const withProps = normalizeProject({
      propertyDefs: [site],
      builtinProperties: { 'network-42ru-600': { site: 'B' } },
    });
    expect(withProps.propertyDefs).toEqual([site]);
    expect(withProps.builtinProperties).toEqual({ 'network-42ru-600': { site: 'B' } });
  });

  it('migrates legacy sideElement kinds, sidePods counts, and side mounts', () => {
    const byKind = normalizeProject({
      racks: [
        {
          id: 'x',
          depthMm: 1000,
          units: 42,
          sideElements: [
            { id: 'b', name: 'B', kind: 'pdu-bay', side: 'left', widthMm: 100, depthMm: 1000, slots: 1, weightKg: 0 },
            { id: 'c', name: 'C', kind: 'cable-manager', side: 'right', widthMm: 150, depthMm: 1000, slots: 0, weightKg: 0 },
            { id: 's', name: 'S', kind: 'sidepod', side: 'right', widthMm: 300, depthMm: 1000, slots: 1, weightKg: 0 },
          ],
        },
      ],
    });
    const [b, c, sp] = byKind.racks[0]!.sideElements;
    expect(b).toMatchObject({ faces: 'rear', inside: true, accepts: ['pdu'] });
    expect(c).toMatchObject({ faces: 'front', accepts: [] });
    expect(sp).toMatchObject({ faces: 'both' });
    expect(sp).not.toHaveProperty('accepts');
    for (const e of byKind.racks[0]!.sideElements) expect(e).not.toHaveProperty('kind');
    expect(footprintTiles({ widthMm: 600, depthMm: 1000, sideElements: byKind.racks[0]!.sideElements }).wide).toBe(2);

    const byPods = normalizeProject({
      racks: [{ id: 'x', depthMm: 1000, units: 42, sidePods: { left: 2, right: 0 } }],
      rackDesigns: [
        {
          id: 'd',
          placements: [{ id: 'p', mount: { kind: 'side', side: 'left', slot: 2 }, portSettings: {}, groupSettings: {} }],
        },
      ],
    });
    expect(byPods.racks[0]!.sideElements).toHaveLength(1);
    expect(byPods.racks[0]!.sideElements[0]).toMatchObject({
      id: 'sidepod-left',
      slots: [
        { position: 22, units: 21 },
        { position: 1, units: 21 },
      ],
      side: 'left',
    });
    expect(byPods.rackDesigns[0]!.placements[0]!.mount).toEqual({ kind: 'side', elementId: 'sidepod-left', slot: 2 });
  });
});

describe('topologies in the project file', () => {
  it('round-trips and defaults to an empty list', () => {
    expect(project().topologies).toEqual([]);
    const p = project({
      topologies: [
        {
          id: 't',
          source: [
            'schema: dc-lab/topology@1',
            'name: T',
            'device_set_groups:',
            '  a: { role: leaf, count: 1, ports: { p: p1 } }',
            '  b: { role: spine, count: 1, ports: { p: p1 } }',
            'view:',
            '  offsets:',
            '    a:',
            '      dx: 10',
            '      dy: -5',
            '  collapsed:',
            '    - b',
            'bom:',
            '  items:',
            '    dev: item',
            '',
          ].join('\n'),
        },
      ],
    });
    expect(normalizeProject(JSON.parse(serializeProject(p))).topologies).toEqual(p.topologies);
    expect(normalizeProject({}).topologies).toEqual([]);
  });

  it('drops device types and optics older files picked in the BOM pane', () => {
    const t = (bom: object) => normalizeProject({ topologies: [{ id: 't', name: 'T', source: '', bom }] }).topologies[0];
    expect(topologyBom(t({ devices: { a: 'd' }, optics: { 'a.p': 'o' }, items: { d: 'i' } }).source)).toEqual({
      items: { d: 'i' },
    });
    expect(topologyBom(t({ devices: { a: 'd' } }).source)).toBeUndefined();
    expect('bom' in t({ devices: { a: 'd' }, items: { d: 'i' } })).toBe(false);
  });
});
