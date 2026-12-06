import { describe, expect, it } from 'vitest';
import { project } from '../../test/builders';
import { topologyBom } from '../topo/bom';
import { normalizeProject, serializeProject } from './serializer';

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
