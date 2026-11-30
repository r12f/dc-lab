import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DESIGN_SCHEMA, type RackDesign } from '../design/types';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import {
  renameGroup,
  renamePartition,
  setDcField,
  setGroupField,
  setPhysicalTopoSections,
  topoDoc,
  type GeneratedDeviceLabel,
  type GeneratedGroupMapping,
} from '../topo/edit';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../topo/hardware';
import { DC_KEYS, GROUP_KEYS, TOPOLOGY_SCHEMA, parseVirtual, type DcSpec } from '../topo/virtual';
import { TopoInspector, compatibleGroupRackDesigns } from '../../features/topo/topo-inspector';
import { TopoModule } from '../../features/topo/topo-module';
import { useAppStore } from '../../state/store';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

const COMMENTED_TOPO = `# Cluster header comment
topology: pod-east
version: 1

# Group definitions
device_set_groups:
  server:
    role: server         # compute nodes
    count: 32
    partitions:
      - { key: su, count: 2 }   # two scale units
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      nic: { ports: "be{1-4}", optic: osfp-800g-dr8 }  # backend NICs

  t0:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 2 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }

# Link rules
topo:
  - name: server-t0      # rail mesh inside each SU
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo16-smf
`;

function makeDesign(overrides: Partial<RackDesign> & Pick<RackDesign, 'id' | 'name'>): RackDesign {
  return {
    schema: DESIGN_SCHEMA,
    abbr: 'RK',
    templateId: 'rack-42u-600x1200',
    placements: [],
    cables: [],
    ...overrides,
  };
}

describe('Topo Builder dc floorplan spec, group rack_design, physical YAML writer, and UI', () => {
  it('parses and validates dc.{id,row_blocks,rows_per_block,tiles_per_row,row_power_kw} while keeping all fields optional', () => {
    expect(DC_KEYS).toEqual(['id', 'row_blocks', 'rows_per_block', 'tiles_per_row', 'row_power_kw']);

    // Existing file with no `dc:` or only `dc: { id }` remains 100% valid:
    const noDc = parseVirtual(COMMENTED_TOPO);
    expect(noDc.problems).toEqual([]);
    expect(noDc.dc).toBeUndefined();

    const fullDcYaml = `topology: hall-1
dc:
  id: dc-west-1
  row_blocks: 2
  rows_per_block: 4
  tiles_per_row: 16
  row_power_kw: 240.5
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`;
    const parsed = parseVirtual(fullDcYaml);
    expect(parsed.problems).toEqual([]);
    const expectedDc: DcSpec = {
      id: 'dc-west-1',
      rowBlocks: 2,
      rowsPerBlock: 4,
      tilesPerRow: 16,
      rowPowerKw: 240.5,
    };
    expect(parsed.dc).toEqual(expectedDc);

    // Integer `row_power_kw` and quoted numeric strings also parse cleanly:
    const intPower = parseVirtual(`dc: { row_blocks: "3", rows_per_block: 2, tiles_per_row: 12, row_power_kw: 180 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`);
    expect(intPower.problems).toEqual([]);
    expect(intPower.dc).toEqual({ rowBlocks: 3, rowsPerBlock: 2, tilesPerRow: 12, rowPowerKw: 180 });

    // Invalid counts (`0`, negative, float, string, blank) and invalid `row_power_kw` (`0`, negative, non-numeric) report clear Problems:
    const invalidDc = parseVirtual(`dc:
  row_blocks: 0
  rows_per_block: 1.5
  tiles_per_row: -4
  row_power_kw: 0
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`);
    expect(invalidDc.problems.map((p) => p.message)).toEqual([
      'dc.row_blocks: must be a positive integer (>= 1)',
      'dc.rows_per_block: must be a positive integer (>= 1)',
      'dc.tiles_per_row: must be a positive integer (>= 1)',
      'dc.row_power_kw: must be a positive number (> 0)',
    ]);

    const invalidDcStrings = parseVirtual(`dc:
  row_blocks: many
  row_power_kw: -12.5
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`);
    expect(invalidDcStrings.problems.map((p) => p.message)).toEqual([
      'dc.row_blocks: must be a positive integer (>= 1)',
      'dc.row_power_kw: must be a positive number (> 0)',
    ]);
  });

  it('parses group.rack_design and validates rack-mounted device placements (allowing shared multi-tier racks)', () => {
    expect(GROUP_KEYS).toEqual(['role', 'count', 'id_format', 'partitions', 'device_type', 'rack_design', 'ports']);

    const sharedRack = makeDesign({
      id: 'colocated-su-rack',
      name: 'Co-located SU Rack',
      placements: [
        {
          id: 'p-gpu',
          deviceId: 'gpu-tray-1ru-lc-4x800g',
          label: 'GPU1',
          mount: { kind: 'rack', position: 1, face: 'front' },
          repeat: 16,
          portSettings: {},
          groupSettings: {},
        },
        {
          id: 'p-tor-1',
          deviceId: 'switch-64x800g-osfp',
          label: 'T0-1',
          mount: { kind: 'rack', position: 20, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
        {
          id: 'p-tor-2',
          deviceId: 'switch-64x800g-osfp',
          label: 'T0-2',
          mount: { kind: 'rack', position: 22, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
    });
    const wrongMountRack = makeDesign({
      id: 'side-only-rack',
      name: 'Side Only Rack',
      placements: [
        {
          id: 'p-side',
          deviceId: 'switch-64x800g-osfp',
          label: 'SIDE1',
          mount: { kind: 'side', elementId: 'pdu-l', slot: 1 },
          portSettings: {},
          groupSettings: {},
        },
      ],
    });
    const spineOnlyRack = makeDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      placements: [
        {
          id: 'p-sp',
          deviceId: 'switch-32x400g-qsfpdd',
          label: 'SP1',
          mount: { kind: 'rack', position: 10, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
    });

    // Co-located multi-tier rack shared by both `server` and `t0` groups passes cleanly:
    let colocatedSrc = setGroupField(COMMENTED_TOPO, 'server', ['rack_design'], 'colocated-su-rack');
    colocatedSrc = setGroupField(colocatedSrc, 't0', ['rack_design'], 'colocated-su-rack');
    const colocatedV = parseVirtual(colocatedSrc);
    expect(colocatedV.problems).toEqual([]);
    expect(colocatedV.groups.map((g) => [g.name, g.rackDesign])).toEqual([
      ['server', 'colocated-su-rack'],
      ['t0', 'colocated-su-rack'],
    ]);
    const colocatedHw = topoHardware(lib, colocatedV);
    expect(hardwareProblems(lib, colocatedV, colocatedHw, [sharedRack, wrongMountRack, spineOnlyRack])).toEqual([]);

    // Missing rack_design and mismatched/side-only rack_design report clear problems when projectRackDesigns is provided:
    const badRackV = parseVirtual(`device_set_groups:
  g_missing:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    rack_design: ghost-rack
    ports: { p: osfp1 }
  g_wrong_dev:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    rack_design: spine-rack
    ports: { p: osfp1 }
  g_side_only:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    rack_design: side-only-rack
    ports: { p: osfp1 }
`);
    expect(badRackV.problems).toEqual([]);
    // Backward compatibility: omitting `projectRackDesigns` skips rack_design lookup:
    expect(hardwareProblems(lib, badRackV)).toEqual([]);

    const rdProblems = rackDesignProblems(lib, badRackV, [sharedRack, wrongMountRack, spineOnlyRack]);
    expect(rdProblems.map((p) => p.message)).toEqual([
      'group g_missing: rack_design "ghost-rack" is not in Rack Designer',
      'group g_wrong_dev: rack_design "Spine Rack" (spine-rack) has no rack-mounted placement of 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
      'group g_side_only: rack_design "Side Only Rack" (side-only-rack) has no rack-mounted placement of 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
    ]);
    expect(hardwareProblems(lib, badRackV, topoHardware(lib, badRackV), [sharedRack, wrongMountRack, spineOnlyRack]).map((p) => p.message)).toEqual(
      rdProblems.map((p) => p.message),
    );

    // Blank/non-string `rack_design` in YAML reports a parseVirtual problem:
    const emptyRackYaml = parseVirtual(`device_set_groups:\n  a:\n    role: tor\n    count: 1\n    rack_design: ""\n    ports: { p: e1 }\n  b:\n    role: tor\n    count: 1\n    rack_design: [bad]\n    ports: { p: e1 }\n`);
    expect(emptyRackYaml.problems.map((p) => p.message)).toEqual([
      'group a: rack_design must not be empty',
      'group b: rack_design must be a string',
    ]);
  });

  it('round-trips setDcField, setGroupField(["rack_design"]), and setPhysicalTopoSections without disturbing comments or formatting', () => {
    // 1. `setDcField` inserts in `DC_KEYS` order, updates in place, and removes `dc:` when all keys become empty:
    let s = setDcField(COMMENTED_TOPO, 'tiles_per_row', 16);
    s = setDcField(s, 'id', 'dc-hall-a');
    s = setDcField(s, 'row_blocks', 2);
    s = setDcField(s, 'rows_per_block', 4);
    s = setDcField(s, 'row_power_kw', 195.5);

    expect(s.indexOf('dc:')).toBeGreaterThan(s.indexOf('version: 1'));
    expect(s.indexOf('dc:')).toBeLessThan(s.indexOf('device_set_groups:'));
    const dcSection = s.slice(s.indexOf('dc:'), s.indexOf('device_set_groups:'));
    expect(dcSection).toBe(
      `dc:\n  id: dc-hall-a\n  row_blocks: 2\n  rows_per_block: 4\n  tiles_per_row: 16\n  row_power_kw: 195.5\n`,
    );
    expect(parseVirtual(s).dc).toEqual({
      id: 'dc-hall-a',
      rowBlocks: 2,
      rowsPerBlock: 4,
      tilesPerRow: 16,
      rowPowerKw: 195.5,
    });

    // Clearing all `dc` fields one by one removes `dc:` completely and restores `COMMENTED_TOPO` verbatim:
    s = setDcField(s, 'id', '');
    s = setDcField(s, 'row_blocks', undefined);
    s = setDcField(s, 'rows_per_block', '');
    s = setDcField(s, 'tiles_per_row', undefined);
    expect(parseVirtual(s).dc).toEqual({ rowPowerKw: 195.5 });
    s = setDcField(s, 'row_power_kw', undefined);
    expect(s).toBe(COMMENTED_TOPO);

    // 2. `setGroupField` inserts `rack_design` right between `device_type` and `ports`, and restores verbatim when cleared:
    const withRack = setGroupField(COMMENTED_TOPO, 'server', ['rack_design'], 'gpu-rack-16');
    expect(withRack).toContain('    device_type: gpu-tray-1ru-lc-4x800g\n    rack_design: gpu-rack-16\n    ports:\n');
    expect(setGroupField(withRack, 'server', ['rack_design'], '')).toBe(COMMENTED_TOPO);

    // 3. `setPhysicalTopoSections` writes idiomatic `device_labels:` & `mapping:` at the end while preserving every line above:
    const deviceLabels: GeneratedDeviceLabel[] = [
      {
        name: 'su',
        values: [
          { value: '1', match: { location: ['R01-01', 'R01-02'] } },
          { value: '2', match: [{ location: 'R02-01', u: '{1-16}' }, { location: 'R02-02' }] },
        ],
      },
      {
        name: 'row_dir',
        values: [
          { value: 'asc', match: { location: 'R{r:01|03}-*' } },
          { value: 'desc', match: { location: 'R{r:02|04}-*' } },
        ],
      },
    ];
    const mapping: GeneratedGroupMapping[] = [
      {
        group: 'server',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}' } }],
        order: [{ by: 'su' }, { by: 'location', dir: '${label.row_dir}' }, { by: 'u', dir: 'desc' }],
      },
      {
        group: 't0',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}', plane: '${set.su.index}' } }],
        order: [{ by: 'su' }, { by: 'location' }, { by: 'u', dir: 'desc' }],
      },
    ];

    const withPhysical = setPhysicalTopoSections(COMMENTED_TOPO, { deviceLabels, mapping });
    // Every single line of COMMENTED_TOPO (comments, inline comments, blank lines) is preserved verbatim above `device_labels:`:
    expect(withPhysical.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    expect(parseVirtual(withPhysical).problems).toEqual([]);

    const parsedDoc = topoDoc(withPhysical);
    expect(parsedDoc.device_labels).toEqual(deviceLabels);
    expect(parsedDoc.mapping).toEqual(mapping);

    // Idempotent re-application and clean replacement without blank-line accumulation:
    expect(setPhysicalTopoSections(withPhysical, { deviceLabels, mapping })).toBe(withPhysical);

    const updatedMapping: GeneratedGroupMapping[] = [
      {
        group: 'server',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}' } }],
      },
    ];
    const replaced = setPhysicalTopoSections(withPhysical, { deviceLabels: [deviceLabels[0]], mapping: updatedMapping });
    expect(replaced.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    const replacedDoc = topoDoc(replaced);
    expect(replacedDoc.device_labels).toEqual([deviceLabels[0]]);
    expect(replacedDoc.mapping).toEqual(updatedMapping);

    // Works seamlessly with subsequent `renameGroup` and `renamePartition` edits:
    const renamedPart = renamePartition(withPhysical, 't0', 0, 'pod');
    expect(renamedPart).toContain('set_keys: { pod: "${label.su}", plane: "${set.pod.index}" }');
    const renamedGrp = renameGroup(renamedPart, 't0', 'leaf_tor');
    expect(renamedGrp).toContain('  - group: leaf_tor\n');

    // Clearing both sections restores `COMMENTED_TOPO` verbatim:
    expect(setPhysicalTopoSections(withPhysical, {})).toBe(COMMENTED_TOPO);
  });

  it('renders dc floorplan Draft inputs in topo.left-top.meta and Rack design Select in GroupPanel with live placement counts', () => {
    const sharedRack = makeDesign({
      id: 'colocated-su-rack',
      name: 'Co-located SU Rack',
      placements: [
        ...Array.from({ length: 16 }, (_, i) => ({
          id: `p-gpu-${i + 1}`,
          deviceId: 'gpu-tray-1ru-lc-4x800g',
          label: `GPU${i + 1}`,
          mount: { kind: 'rack' as const, position: i + 1, face: 'front' as const },
          portSettings: {},
          groupSettings: {},
        })),
        {
          id: 'p-tor-1',
          deviceId: 'switch-64x800g-osfp',
          label: 'T0-1',
          mount: { kind: 'rack', position: 20, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
    });
    const torOnlyRack = makeDesign({
      id: 'tor-2x-rack',
      name: 'Dedicated T0 Rack',
      placements: [
        {
          id: 't1',
          deviceId: 'switch-64x800g-osfp',
          label: 'T0-1',
          mount: { kind: 'rack', position: 20, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
        {
          id: 't2',
          deviceId: 'switch-64x800g-osfp',
          label: 'T0-2',
          mount: { kind: 'rack', position: 22, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
    });
    const allDesigns = [torOnlyRack, sharedRack];

    // Compatible rack design filtering & repeatable placement count:
    expect(compatibleGroupRackDesigns(lib, allDesigns, 'gpu-tray-1ru-lc-4x800g').map((x) => [x.design.id, x.count])).toEqual([
      ['colocated-su-rack', 16],
    ]);
    expect(compatibleGroupRackDesigns(lib, allDesigns, 'switch-64x800g-osfp').map((x) => [x.design.id, x.count])).toEqual([
      ['colocated-su-rack', 1],
      ['tor-2x-rack', 2],
    ]);

    // Render `TopoModule` (`topo.left-top.meta`) with `dc` floorplan fields populated:
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      let topoSrc = setDcField(COMMENTED_TOPO, 'id', 'dc-north');
      topoSrc = setDcField(topoSrc, 'row_blocks', 2);
      topoSrc = setDcField(topoSrc, 'rows_per_block', 6);
      topoSrc = setDcField(topoSrc, 'tiles_per_row', 14);
      topoSrc = setDcField(topoSrc, 'row_power_kw', 250);

      const nextProject: Project = {
        ...emptyProject(),
        rackDesigns: allDesigns,
        topologies: [
          {
            schema: TOPOLOGY_SCHEMA,
            id: 'pod-east',
            name: 'Pod East',
            source: topoSrc,
          },
        ],
      };
      const nextSelected = { ...prevSelected, topo: 'pod-east' };
      Object.assign(initial, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });

      const moduleHtml = renderToStaticMarkup(<TopoModule />);
      expect(moduleHtml).toContain('aria-label="Topology name"');
      expect(moduleHtml).toContain('aria-label="DC id"');
      expect(moduleHtml).toContain('aria-label="Row blocks"');
      expect(moduleHtml).toContain('value="2"');
      expect(moduleHtml).toContain('aria-label="Rows / block"');
      expect(moduleHtml).toContain('value="6"');
      expect(moduleHtml).toContain('aria-label="Tiles / row"');
      expect(moduleHtml).toContain('value="14"');
      expect(moduleHtml).toContain('aria-label="Row power (kW)"');
      expect(moduleHtml).toContain('value="250"');

      // Render `TopoInspector` (`GroupPanel`) for `t0` and verify `Rack design` options + fallback labels:
      const v = parseVirtual(topoSrc);
      const hw = topoHardware(lib, v);
      const groupHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={topoSrc}
          virtual={v}
          hardware={hw}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(groupHtml).toContain('aria-label="Rack design"');
      expect(groupHtml).toContain('>Auto (match from Rack Designer)</option>');
      expect(groupHtml).toContain('>Co-located SU Rack (1 placement)</option>');
      expect(groupHtml).toContain('>Dedicated T0 Rack (2 placements)</option>');

      // Stale/incompatible `rack_design` on `server` renders explicit fallback `<option>` so the user can see & reset it:
      const incompatibleSrc = setGroupField(topoSrc, 'server', ['rack_design'], 'tor-2x-rack');
      const incompatibleV = parseVirtual(incompatibleSrc);
      const incompatibleHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={incompatibleSrc}
          virtual={incompatibleV}
          hardware={topoHardware(lib, incompatibleV)}
          selection={{ kind: 'group', name: 'server' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(incompatibleHtml).toContain('>Dedicated T0 Rack (incompatible)</option>');
      expect(incompatibleHtml).toContain('>Co-located SU Rack (16 placements)</option>');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
