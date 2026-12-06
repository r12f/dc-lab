import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { linkPickKey } from './bom';
import { buildGroupDevices, createGroupIdPreviewer, supportedIdVariables } from './devices';
import { setPhysicalTopoSections } from './edit';
import { hardwareProblems, topoHardware } from './hardware';
import { SAMPLE_TOPOLOGY } from './sample';
import {
  setTopologyBom,
  setTopologyName,
  setTopologySchema,
  setTopologyView,
  topologyBom,
  topologyName,
  topologyView,
  type Topology,
} from './source';
import { parseVirtual } from './virtual';

const COMMENTED_BASE_YAML = [
  '# File header comment',
  'schema: dc-lab/topology@1 # schema comment',
  'name: Production Fabric # display name comment',
  '',
  '# Virtual tiers',
  'device_set_groups:',
  '  server:',
  '    role: server',
  '    count: 4',
  '    device_type: srv-800g',
  '    id_format: "{dc.id}-{topology.id}-{group.id}-{device.index:2}"',
  '    ports:',
  '      nic: { ports: "be{1-2}{a-b}", optic: osfp-800g-2xdr4 }',
  '  t0:',
  '    role: tor',
  '    count: 2',
  '    device_type: sw-800g',
  '    ports:',
  '      down: { ports: "osfp{1-4}{a-b}", optic: osfp-800g-2xdr4-ihs }',
  '',
  'topo:',
  '  - name: server-t0 # keep inline link comment',
  '    from: { group: server, ports: nic }',
  '    to:   { group: t0, ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '    cable: mpo12-smf',
  '',
].join('\n');

function buildSourceTestLib() {
  const srv = device({
    id: 'srv-800g',
    name: 'Server 4x800G',
    category: 'server',
    ports: [
      portGroup({
        id: 'be',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: '2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  const sw = device({
    id: 'sw-800g',
    name: 'Switch 8x800G',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
    ],
  });
  return library({ devices: [srv, sw] });
}

describe('topology YAML source (schema, name, view, bom inside DSL)', () => {
  it('validates schema/name, rejects legacy topology/version keys, ignores view/bom, and defaults dc.id to topology id', () => {
    const withViewAndBom = setTopologyBom(
      setTopologyView(COMMENTED_BASE_YAML, {
        offsets: { server: { dx: 40, dy: -20 } },
        collapsed: ['t0'],
      }),
      {
        items: {
          'sw-800g': 'vendor-sw-1',
          [linkPickKey('server-t0')]: 'vendor-cable-1',
        },
      },
    );

    const baseV = parseVirtual(COMMENTED_BASE_YAML, 'prod-fabric-id');
    const enrichedV = parseVirtual(withViewAndBom, 'prod-fabric-id');

    expect(baseV.problems).toEqual([]);
    expect(enrichedV.problems).toEqual([]);
    expect(enrichedV).toEqual(baseV);
    expect(enrichedV.id).toBe('prod-fabric-id');
    expect(enrichedV.name).toBe('Production Fabric');

    const serverGroup = enrichedV.groups.find((g) => g.name === 'server')!;
    const devices = buildGroupDevices(serverGroup, enrichedV);
    expect(devices.map((d) => d.id)).toEqual([
      'prod-fabric-id-prod-fabric-id-server-01',
      'prod-fabric-id-prod-fabric-id-server-02',
      'prod-fabric-id-prod-fabric-id-server-03',
      'prod-fabric-id-prod-fabric-id-server-04',
    ]);
    const hints = new Map(supportedIdVariables(serverGroup, enrichedV).map((h) => [h.token, h.example]));
    expect(hints.get('{dc.id}')).toBe('prod-fabric-id');
    expect(hints.get('{topology.id}')).toBe('prod-fabric-id');
    expect(createGroupIdPreviewer(serverGroup, enrichedV)(serverGroup.idFormat)).toEqual({
      first: 'prod-fabric-id-prod-fabric-id-server-01',
      last: 'prod-fabric-id-prod-fabric-id-server-04',
      count: 4,
    });

    const badSchema = parseVirtual(setTopologySchema(COMMENTED_BASE_YAML, 'dc-lab/topology@99'), 'x');
    expect(badSchema.problems.some((p) => p.message.includes('schema: expected "dc-lab/topology@1"'))).toBe(true);

    const badName = parseVirtual('schema: dc-lab/topology@1\nname: [a, b]\ndevice_set_groups: {}\n', 'x');
    expect(badName.problems.some((p) => p.message.includes('name: must be a string'))).toBe(true);

    const legacyRaw = parseVirtual('topology: old-id\nversion: 1\ndevice_set_groups: {}\n', 'x');
    expect(legacyRaw.problems.some((p) => p.message.includes('not topology, version'))).toBe(true);

    const lib = buildSourceTestLib();
    const baseHw = topoHardware(lib, baseV);
    const enrichedHw = topoHardware(lib, enrichedV);
    expect(hardwareProblems(lib, baseV, baseHw)).toEqual([]);
    expect(hardwareProblems(lib, enrichedV, enrichedHw)).toEqual([]);
    expect(synthesizeDcLayoutFromTopo({ topo: enrichedV, rackDesigns: [], lib }).warnings).toEqual(
      synthesizeDcLayoutFromTopo({ topo: baseV, rackDesigns: [], lib }).warnings,
    );
  });

  it('memoizes topologyName, topologyView, and topologyBom per source string and preserves every comment across lossless writes', () => {
    const trickyNames = ['Core: East #1', 'true', '42', 'Pod "Alpha"', '', 'North Fabric'];
    let cur = COMMENTED_BASE_YAML;
    for (const candidate of trickyNames) {
      cur = setTopologyName(cur, candidate);
      expect(topologyName(cur)).toBe(candidate);
      expect(cur).toContain('# File header comment');
      expect(cur).toContain('# schema comment');
      expect(cur).toContain('# display name comment');
      expect(cur).toContain('# Virtual tiers');
      expect(cur).toContain('# keep inline link comment');
      expect(parseVirtual(cur, 'prod').problems).toEqual([]);
    }

    const withBom = setTopologyBom(COMMENTED_BASE_YAML, {
      items: {
        'sw-800g': 'acme-sw',
        [linkPickKey('server-t0')]: 'acme-cable',
      },
    });
    expect(topologyBom(withBom)).toEqual({
      items: {
        'sw-800g': 'acme-sw',
        [linkPickKey('server-t0')]: 'acme-cable',
      },
    });
    expect(setTopologyBom(withBom, undefined)).toBe(COMMENTED_BASE_YAML);

    const withBoth = setTopologyView(withBom, {
      offsets: { t0: { dx: 120, dy: 45 } },
      collapsed: ['server'],
    });
    expect(withBoth.indexOf('\nview:')).toBeLessThan(withBoth.indexOf('\nbom:'));
    expect(topologyView(withBoth)).toEqual({
      offsets: { t0: { dx: 120, dy: 45 } },
      collapsed: ['server'],
    });
    expect(topologyBom(withBoth)).toEqual(topologyBom(withBom));

    expect(topologyView(withBoth)).toBe(topologyView(withBoth));
    expect(topologyBom(withBoth)).toBe(topologyBom(withBoth));

    expect(setTopologyView(withBoth, undefined)).toBe(withBom);
    expect(setTopologyBom(setTopologyView(withBoth, undefined), undefined)).toBe(COMMENTED_BASE_YAML);

    const withPhysical = setPhysicalTopoSections(withBoth, {
      deviceLabels: [{ name: 'rack', values: [{ value: 'R01-01', match: { location: 'R01-01' } }] }],
      mapping: undefined,
    });
    expect(withPhysical.indexOf('device_labels:')).toBeGreaterThan(withPhysical.indexOf('topo:'));
    expect(withPhysical.indexOf('device_labels:')).toBeLessThan(withPhysical.indexOf('view:'));
    expect(topologyView(withPhysical)).toEqual(topologyView(withBoth));
    expect(topologyBom(withPhysical)).toEqual(topologyBom(withBoth));
  });
});

const _assertExactTopologyShape: Topology = { id: 'x', source: SAMPLE_TOPOLOGY };
void _assertExactTopologyShape;
