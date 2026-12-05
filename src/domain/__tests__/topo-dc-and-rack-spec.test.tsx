import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DESIGN_SCHEMA, type RackDesign } from '../design/types';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import {
  DC_EDIT_ORDER,
  deleteGroup,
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
import {
  TopoInspector,
  compatibleGroupRackDesigns,
  formatDcSpecSummary,
  type TopoSelection,
} from '../../features/topo/topo-inspector';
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
      - { key: plane, count: 2, per: su }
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
    templateId: 'network-42ru-600',
    placements: [],
    cables: [],
    ...overrides,
  };
}

describe('Topo Builder dc floorplan spec, group rack_design, physical YAML writer, and UI', () => {
  it('parses and validates dc.{id,colo_rows,colo_columns,colo_power_kw,row_blocks,rows_per_block,tiles_per_row,row_power_kw} while rejecting dc.colos and half-set grids', () => {
    expect(DC_KEYS).toEqual([
      'id',
      'colo_rows',
      'colo_columns',
      'colo_power_kw',
      'row_blocks',
      'rows_per_block',
      'tiles_per_row',
      'row_power_kw',
    ]);
    expect(DC_EDIT_ORDER.slice(-DC_KEYS.length)).toEqual(DC_KEYS);

    // Existing file with no `dc:` or without `colo_rows` / `colo_columns` / `colo_power_kw` parses to the exact same `DcSpec` as before `colos` existed:
    const noDc = parseVirtual(COMMENTED_TOPO);
    expect(noDc.problems).toEqual([]);
    expect(noDc.dc).toBeUndefined();

    const legacyDcYaml = `topology: hall-1
dc:
  id: dc-west-1
  row_blocks: 2
  rows_per_block: 4
  tiles_per_row: 16
  row_power_kw: 240.5
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`;
    const legacyParsed = parseVirtual(legacyDcYaml);
    expect(legacyParsed.problems).toEqual([]);
    expect(legacyParsed.dc).toEqual({
      id: 'dc-west-1',
      rowBlocks: 2,
      rowsPerBlock: 4,
      tilesPerRow: 16,
      rowPowerKw: 240.5,
    });
    expect(Object.hasOwn(legacyParsed.dc!, 'coloRows')).toBe(false);
    expect(Object.hasOwn(legacyParsed.dc!, 'coloColumns')).toBe(false);
    expect(Object.hasOwn(legacyParsed.dc!, 'coloPowerKw')).toBe(false);

    const fullDcYaml = `topology: dc-campus
dc:
  id: dc-west-1
  colo_rows: 4
  colo_columns: 8
  colo_power_kw: 30000
  row_blocks: 4
  rows_per_block: 10
  tiles_per_row: 40
  row_power_kw: 750.5
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`;
    const parsed = parseVirtual(fullDcYaml);
    expect(parsed.problems).toEqual([]);
    const expectedDc: DcSpec = {
      id: 'dc-west-1',
      coloRows: 4,
      coloColumns: 8,
      coloPowerKw: 30000,
      rowBlocks: 4,
      rowsPerBlock: 10,
      tilesPerRow: 40,
      rowPowerKw: 750.5,
    };
    expect(parsed.dc).toEqual(expectedDc);

    // Fractional `colo_power_kw`, integer `row_power_kw`, and quoted numeric strings also parse cleanly:
    const intPower = parseVirtual(
      `dc: { colo_rows: "2", colo_columns: "3", colo_power_kw: "12500.75", row_blocks: "3", rows_per_block: 2, tiles_per_row: 12, row_power_kw: 180 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(intPower.problems).toEqual([]);
    expect(intPower.dc).toEqual({
      coloRows: 2,
      coloColumns: 3,
      coloPowerKw: 12500.75,
      rowBlocks: 3,
      rowsPerBlock: 2,
      tilesPerRow: 12,
      rowPowerKw: 180,
    });

    // Removed `dc.colos` key reports the exact replacement problem (without duplicate `dc takes ...` noise unless another unknown key is present):
    const replacedColos = parseVirtual(
      `dc:\n  id: dc1\n  colos: 4\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(replacedColos.problems.map((p) => p.message)).toEqual([
      'dc.colos was replaced by colo_rows × colo_columns',
    ]);
    expect(replacedColos.dc).toEqual({ id: 'dc1' });

    const replacedColosAndUnknown = parseVirtual(
      `dc:\n  colos: 4\n  region: east\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(replacedColosAndUnknown.problems.map((p) => p.message)).toEqual([
      'dc takes id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw, not region',
      'dc.colos was replaced by colo_rows × colo_columns',
    ]);

    // Half-set grid (`colo_rows` without `colo_columns`, or `colo_columns` without `colo_rows`) reports `dc.colo_rows and dc.colo_columns go together`:
    const onlyRows = parseVirtual(
      `dc:\n  id: dc1\n  colo_rows: 4\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(onlyRows.problems.map((p) => p.message)).toEqual(['dc.colo_rows and dc.colo_columns go together']);
    expect(onlyRows.dc).toEqual({ id: 'dc1', coloRows: 4 });

    const onlyCols = parseVirtual(
      `dc:\n  id: dc1\n  colo_columns: 8\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(onlyCols.problems.map((p) => p.message)).toEqual(['dc.colo_rows and dc.colo_columns go together']);
    expect(onlyCols.dc).toEqual({ id: 'dc1', coloColumns: 8 });

    // Invalid counts (`0`, negative, float, string, blank, null, bool, collection) and invalid power budgets report clear Problems:
    const invalidDc = parseVirtual(`dc:
  colo_rows: 0
  colo_columns: -1
  colo_power_kw: 0
  row_blocks: 0
  rows_per_block: 1.5
  tiles_per_row: -4
  row_power_kw: 0
device_set_groups:
  a: { role: tor, count: 1, ports: { p: e1 } }
`);
    expect(invalidDc.problems.map((p) => p.message)).toEqual([
      'dc.colo_rows: must be a positive integer (>= 1)',
      'dc.colo_columns: must be a positive integer (>= 1)',
      'dc.colo_power_kw: must be a positive number (> 0)',
      'dc.row_blocks: must be a positive integer (>= 1)',
      'dc.rows_per_block: must be a positive integer (>= 1)',
      'dc.tiles_per_row: must be a positive integer (>= 1)',
      'dc.row_power_kw: must be a positive number (> 0)',
    ]);

    for (const badGridVal of ['0', '-2', '1.5', 'many', '""', 'null', 'true', '[2]', '{ n: 2 }']) {
      const badRows = parseVirtual(
        `dc:\n  colo_rows: ${badGridVal}\n  colo_columns: 8\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
      );
      expect(badRows.problems.map((p) => p.message)).toEqual([
        'dc.colo_rows: must be a positive integer (>= 1)',
      ]);
      expect(badRows.dc?.coloRows).toBeUndefined();
      expect(badRows.dc?.coloColumns).toBe(8);

      const badCols = parseVirtual(
        `dc:\n  colo_rows: 4\n  colo_columns: ${badGridVal}\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
      );
      expect(badCols.problems.map((p) => p.message)).toEqual([
        'dc.colo_columns: must be a positive integer (>= 1)',
      ]);
      expect(badCols.dc?.coloRows).toBe(4);
      expect(badCols.dc?.coloColumns).toBeUndefined();
    }
    for (const badColoKw of ['-12.5', 'lots', '""', 'null', 'false', '[30000]', '{ kw: 30000 }']) {
      const res = parseVirtual(`dc:\n  colo_power_kw: ${badColoKw}\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`);
      expect(res.problems.map((p) => p.message)).toEqual(['dc.colo_power_kw: must be a positive number (> 0)']);
      expect(res.dc?.coloPowerKw).toBeUndefined();
    }
  });

  it('parses group.rack_design and validates rack-mounted device placements (allowing shared multi-tier racks)', () => {
    expect(GROUP_KEYS).toEqual([
      'role',
      'count',
      'id_format',
      'partitions',
      'device_type',
      'rack_design',
      'row_position',
      'ports',
    ]);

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

  it('parses and validates group.row_position (omitted, center, ends, invalid strings, and non-string types)', () => {
    // Omitted `row_position` leaves `rowPosition` undefined (not present on VGroup) and reports 0 problems:
    const omitted = parseVirtual(COMMENTED_TOPO);
    expect(omitted.problems).toEqual([]);
    for (const g of omitted.groups) {
      expect(g.rowPosition).toBeUndefined();
      expect(Object.hasOwn(g, 'rowPosition')).toBe(false);
    }

    // Valid `'center'` and `'ends'` (including whitespace-padded quoted strings) parse cleanly:
    const validRowPos = parseVirtual(`device_set_groups:
  g_default:
    role: server
    count: 4
    ports: { p: e1 }
  g_center:
    role: tor
    count: 2
    row_position: center
    ports: { p: e1 }
  g_ends:
    role: leaf
    count: 2
    row_position: ends
    ports: { p: e1 }
  g_padded:
    role: spine
    count: 2
    row_position: " ends "
    ports: { p: e1 }
`);
    expect(validRowPos.problems).toEqual([]);
    expect(validRowPos.groups.map((g) => [g.name, g.rowPosition])).toEqual([
      ['g_default', undefined],
      ['g_center', 'center'],
      ['g_ends', 'ends'],
      ['g_padded', 'ends'],
    ]);

    // Invalid string values and non-string types report clear validation problems and leave `rowPosition` undefined:
    const invalidRowPos = parseVirtual(`device_set_groups:
  g_middle:
    role: tor
    count: 1
    row_position: middle
    ports: { p: e1 }
  g_empty:
    role: tor
    count: 1
    row_position: ""
    ports: { p: e1 }
  g_null:
    role: tor
    count: 1
    row_position:
    ports: { p: e1 }
  g_num:
    role: tor
    count: 1
    row_position: 1
    ports: { p: e1 }
  g_bool:
    role: tor
    count: 1
    row_position: true
    ports: { p: e1 }
  g_list:
    role: tor
    count: 1
    row_position: [center]
    ports: { p: e1 }
  g_map:
    role: tor
    count: 1
    row_position: { side: ends }
    ports: { p: e1 }
`);
    expect(invalidRowPos.problems.map((p) => p.message)).toEqual([
      'group g_middle: row_position must be "center" or "ends"',
      'group g_empty: row_position must be "center" or "ends"',
      'group g_null: row_position must be "center" or "ends"',
      'group g_num: row_position must be "center" or "ends"',
      'group g_bool: row_position must be "center" or "ends"',
      'group g_list: row_position must be "center" or "ends"',
      'group g_map: row_position must be "center" or "ends"',
    ]);
    for (const g of invalidRowPos.groups) {
      expect(g.rowPosition).toBeUndefined();
    }
  });

  it('round-trips setDcField, setGroupField(["rack_design"]), and setPhysicalTopoSections without disturbing comments or formatting', () => {
    // 1. `setDcField` inserts in `DC_KEYS` order, updates in place, and removes `dc:` when all keys become empty:
    let s = setDcField(COMMENTED_TOPO, 'tiles_per_row', 16);
    s = setDcField(s, 'row_power_kw', 195.5);
    s = setDcField(s, 'colo_power_kw', 30000);
    s = setDcField(s, 'id', 'dc-hall-a');
    s = setDcField(s, 'colo_columns', 8);
    s = setDcField(s, 'row_blocks', 2);
    s = setDcField(s, 'colo_rows', 4);
    s = setDcField(s, 'rows_per_block', 4);

    expect(s.indexOf('dc:')).toBeGreaterThan(s.indexOf('version: 1'));
    expect(s.indexOf('dc:')).toBeLessThan(s.indexOf('device_set_groups:'));
    const dcSection = s.slice(s.indexOf('dc:'), s.indexOf('device_set_groups:'));
    expect(dcSection).toBe(
      `dc:\n  id: dc-hall-a\n  colo_rows: 4\n  colo_columns: 8\n  colo_power_kw: 30000\n  row_blocks: 2\n  rows_per_block: 4\n  tiles_per_row: 16\n  row_power_kw: 195.5\n`,
    );
    expect(parseVirtual(s).dc).toEqual({
      id: 'dc-hall-a',
      coloRows: 4,
      coloColumns: 8,
      coloPowerKw: 30000,
      rowBlocks: 2,
      rowsPerBlock: 4,
      tilesPerRow: 16,
      rowPowerKw: 195.5,
    });

    // Clearing all `dc` fields one by one removes `dc:` completely and restores `COMMENTED_TOPO` verbatim:
    s = setDcField(s, 'id', '');
    s = setDcField(s, 'colo_rows', '');
    s = setDcField(s, 'colo_columns', undefined);
    s = setDcField(s, 'colo_power_kw', undefined);
    s = setDcField(s, 'row_blocks', undefined);
    s = setDcField(s, 'rows_per_block', '');
    s = setDcField(s, 'tiles_per_row', undefined);
    expect(parseVirtual(s).dc).toEqual({ rowPowerKw: 195.5 });
    s = setDcField(s, 'row_power_kw', undefined);
    expect(s).toBe(COMMENTED_TOPO);

    // Flow `dc: { ... }` maps also insert and clear `colo_rows` / `colo_columns` / `colo_power_kw` in `DC_KEYS` order:
    const flowBase = `topology: pod-flow\ndc: { id: dc1, row_blocks: 4, tiles_per_row: 40 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`;
    let flowEdited = setDcField(flowBase, 'colo_power_kw', 30000);
    flowEdited = setDcField(flowEdited, 'colo_columns', 8);
    flowEdited = setDcField(flowEdited, 'colo_rows', 4);
    expect(flowEdited).toContain(
      'dc: { id: dc1, colo_rows: 4, colo_columns: 8, colo_power_kw: 30000, row_blocks: 4, tiles_per_row: 40 }\n',
    );
    flowEdited = setDcField(flowEdited, 'colo_rows', undefined);
    flowEdited = setDcField(flowEdited, 'colo_columns', '');
    flowEdited = setDcField(flowEdited, 'colo_power_kw', '');
    expect(flowEdited).toBe(flowBase);

    // 2. `setGroupField` inserts `rack_design` and `row_position` in `GROUP_KEYS` order (`device_type` -> `rack_design` -> `row_position` -> `ports`), trims strings, and restores verbatim when cleared:
    const withRack = setGroupField(COMMENTED_TOPO, 'server', ['rack_design'], 'gpu-rack-16');
    expect(withRack).toContain('    device_type: gpu-tray-1ru-lc-4x800g\n    rack_design: gpu-rack-16\n    ports:\n');
    const withRackAndRowPos = setGroupField(withRack, 'server', ['row_position'], '  ends  ');
    expect(withRackAndRowPos).toContain(
      '    device_type: gpu-tray-1ru-lc-4x800g\n    rack_design: gpu-rack-16\n    row_position: ends\n    ports:\n',
    );
    expect(parseVirtual(withRackAndRowPos).groups.find((g) => g.name === 'server')?.rowPosition).toBe('ends');
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], '   ')).toBe(withRack);
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], undefined)).toBe(withRack);
    expect(setGroupField(withRack, 'server', ['rack_design'], '')).toBe(COMMENTED_TOPO);

    const rowPosWithoutRack = setGroupField(COMMENTED_TOPO, 't0', ['row_position'], 'ends');
    expect(rowPosWithoutRack).toContain(
      '    device_type: switch-64x800g-osfp\n    row_position: ends\n    ports:\n',
    );
    expect(setGroupField(rowPosWithoutRack, 't0', ['row_position'], '')).toBe(COMMENTED_TOPO);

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
      topoSrc = setDcField(topoSrc, 'colo_rows', 4);
      topoSrc = setDcField(topoSrc, 'colo_columns', 8);
      topoSrc = setDcField(topoSrc, 'colo_power_kw', 30000);
      topoSrc = setDcField(topoSrc, 'row_blocks', 4);
      topoSrc = setDcField(topoSrc, 'rows_per_block', 10);
      topoSrc = setDcField(topoSrc, 'tiles_per_row', 40);
      topoSrc = setDcField(topoSrc, 'row_power_kw', 750);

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
      // `topo.left-top.meta` (`div.pad.topo-name`) holds ONLY `Topology name` (no duplicate `dc` inputs):
      const metaMatch = /<div class="pad topo-name">([\s\S]*?)<\/div>/.exec(moduleHtml);
      expect(metaMatch).not.toBeNull();
      expect(metaMatch![1]).toContain('aria-label="Topology name"');
      expect(metaMatch![1]).not.toContain('DC id');
      expect(metaMatch![1]).not.toContain('Colo rows');
      expect(metaMatch![1]).not.toContain('Colo columns');
      expect(metaMatch![1]).not.toContain('Row blocks');
      expect(moduleHtml).not.toContain('topo-dc-grid');

      // `topo.left-bottom.dc-spec` (`TopoInspector` when `selection === undefined`) renders `DC spec` inputs in `DC_KEYS` order + derived summary:
      expect(moduleHtml).toContain('<h3>DC spec</h3>');
      expect(moduleHtml).not.toContain('aria-label="Colos"');
      const dcIdIdx = moduleHtml.indexOf('aria-label="DC id"');
      const coloRowsIdx = moduleHtml.indexOf('aria-label="Colo rows"');
      const coloColsIdx = moduleHtml.indexOf('aria-label="Colo columns"');
      const coloPowerIdx = moduleHtml.indexOf('aria-label="Colo power (kW)"');
      const rowBlocksIdx = moduleHtml.indexOf('aria-label="Row blocks"');
      const rowsPerBlockIdx = moduleHtml.indexOf('aria-label="Rows / block"');
      const tilesPerRowIdx = moduleHtml.indexOf('aria-label="Tiles / row"');
      const rowPowerIdx = moduleHtml.indexOf('aria-label="Row power (kW)"');
      expect(dcIdIdx).toBeGreaterThan(-1);
      expect(coloRowsIdx).toBeGreaterThan(dcIdIdx);
      expect(coloColsIdx).toBeGreaterThan(coloRowsIdx);
      expect(coloPowerIdx).toBeGreaterThan(coloColsIdx);
      expect(rowBlocksIdx).toBeGreaterThan(coloPowerIdx);
      expect(rowsPerBlockIdx).toBeGreaterThan(rowBlocksIdx);
      expect(tilesPerRowIdx).toBeGreaterThan(rowsPerBlockIdx);
      expect(rowPowerIdx).toBeGreaterThan(tilesPerRowIdx);
      expect(moduleHtml).toMatch(/aria-label="DC id"[^>]*value="dc-north"/);
      expect(moduleHtml).toMatch(/aria-label="Colo rows"[^>]*value="4"/);
      expect(moduleHtml).toMatch(/aria-label="Colo columns"[^>]*value="8"/);
      expect(moduleHtml).toMatch(/aria-label="Colo power \(kW\)"[^>]*value="30000"/);
      expect(moduleHtml).toMatch(/aria-label="Row blocks"[^>]*value="4"/);
      expect(moduleHtml).toMatch(/aria-label="Rows \/ block"[^>]*value="10"/);
      expect(moduleHtml).toMatch(/aria-label="Tiles \/ row"[^>]*value="40"/);
      expect(moduleHtml).toMatch(/aria-label="Row power \(kW\)"[^>]*value="750"/);
      expect(moduleHtml).toMatch(
        /aria-label="DC summary"[^>]*>4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC<\/p>/,
      );
      expect(formatDcSpecSummary(undefined)).toBeUndefined();
      expect(formatDcSpecSummary({ id: 'dc-only' })).toBeUndefined();
      expect(formatDcSpecSummary({ coloRows: 4 })).toBeUndefined();
      expect(formatDcSpecSummary({ coloColumns: 8 })).toBeUndefined();
      expect(
        formatDcSpecSummary({
          coloRows: 4,
          coloColumns: 8,
          coloPowerKw: 30000,
          rowBlocks: 4,
          rowsPerBlock: 10,
          tilesPerRow: 40,
        }),
      ).toBe('4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC');
      expect(
        formatDcSpecSummary({
          coloRows: 1,
          coloColumns: 1,
          coloPowerKw: 15000,
          rowBlocks: 1,
          rowsPerBlock: 1,
          tilesPerRow: 1,
        }),
      ).toBe('1 × 1 = 1 colo × 1 row × 1 tile · 15,000 kW per colo · 15,000 kW DC');
      expect(formatDcSpecSummary({ coloRows: 4, coloColumns: 8, coloPowerKw: 30000 })).toBe(
        '4 × 8 = 32 colos · 30,000 kW per colo · 960,000 kW DC',
      );
      expect(formatDcSpecSummary({ coloPowerKw: 30000 })).toBe('30,000 kW per colo');
      expect(formatDcSpecSummary({ coloRows: 4, coloColumns: 8 })).toBe('4 × 8 = 32 colos');
      expect(
        formatDcSpecSummary({ rowBlocks: 2, rowsPerBlock: 6, tilesPerRow: 14, rowPowerKw: 250 }),
      ).toBe('12 rows × 14 tiles per colo · 3,000 kW per colo');
      expect(formatDcSpecSummary({ rowBlocks: 3, tilesPerRow: 16, rowPowerKw: 180.5 })).toBe(
        '3 row blocks/colo · 16 tiles/row · 180.5 kW/row',
      );

      // Render `TopoInspector` (`GroupPanel`) for `t0` and verify `Rack design` options + deselect button:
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
      expect(groupHtml).toContain('<h3>Device set group</h3>');
      expect(groupHtml).toContain('aria-label="Deselect"');
      expect(groupHtml).not.toContain('<h3>DC spec</h3>');
      expect(groupHtml).toContain('aria-label="Rack design"');
      expect(groupHtml).toContain('>Auto (match from Rack Designer)</option>');
      expect(groupHtml).toContain('>Co-located SU Rack (1 placement)</option>');
      expect(groupHtml).toContain('>Dedicated T0 Rack (2 placements)</option>');

      // `Row position` `<select>` sits directly below `Rack design` and above `Partitions`:
      const rackFieldIdx = groupHtml.indexOf('aria-label="Rack design"');
      const rowPosFieldIdx = groupHtml.indexOf('aria-label="Row position"');
      const partIdx = groupHtml.indexOf('<h3>Partitions</h3>');
      expect(rackFieldIdx).toBeGreaterThan(-1);
      expect(rowPosFieldIdx).toBeGreaterThan(rackFieldIdx);
      expect(partIdx).toBeGreaterThan(rowPosFieldIdx);
      expect(groupHtml).toMatch(
        /<option value="" selected="">Middle of row — downlink shortest \(default\)<\/option>/,
      );
      expect(groupHtml).toContain('<option value="ends">Row ends — uplink / aisle shortest</option>');
      expect(groupHtml).not.toContain('invalid —');

      // Explicit `row_position: center` in YAML renders cleanly with `<option value="center">` selected and zero warnings:
      const centerSrc = setGroupField(topoSrc, 't0', ['row_position'], 'center');
      const centerV = parseVirtual(centerSrc);
      expect(centerV.problems).toEqual([]);
      const centerHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={centerSrc}
          virtual={centerV}
          hardware={topoHardware(lib, centerV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(centerHtml).toMatch(
        /<option value="center" selected="">Middle of row — downlink shortest \(center\)<\/option>/,
      );
      expect(centerHtml).not.toContain('invalid —');

      // Explicit `row_position: ends` selects `Row ends — uplink / aisle shortest`:
      const endsSrc = setGroupField(topoSrc, 't0', ['row_position'], 'ends');
      const endsV = parseVirtual(endsSrc);
      expect(endsV.problems).toEqual([]);
      const endsHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={endsSrc}
          virtual={endsV}
          hardware={topoHardware(lib, endsV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(endsHtml).toMatch(
        /<option value="ends" selected="">Row ends — uplink \/ aisle shortest<\/option>/,
      );

      // Invalid non-empty `row_position` in raw YAML surfaces an `(invalid — ...)` fallback option in the dropdown:
      const invalidRowSrc = topoSrc.replace('    role: tor\n', '    role: tor\n    row_position: middle\n');
      const invalidRowV = parseVirtual(invalidRowSrc);
      expect(invalidRowV.problems.map((p) => p.message)).toEqual([
        'group t0: row_position must be "center" or "ends"',
      ]);
      const invalidRowHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={invalidRowSrc}
          virtual={invalidRowV}
          hardware={topoHardware(lib, invalidRowV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(invalidRowHtml).toMatch(
        /<option value="middle" selected="">middle \(invalid — must be center or ends\)<\/option>/,
      );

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

  it('switches TopoInspector between DC spec and GroupPanel/LinkPanel, commits dc edits, and returns to DC spec on Deselect, Escape, or stale selection', async () => {
    class FakeIFrameElement {}
    type Listener = (ev: Record<string, unknown>) => void;
    class FakeNode {
      readonly nodeType: number;
      readonly nodeName: string;
      ownerDocument: FakeDocument;
      parentNode: FakeNode | null = null;
      childNodes: FakeNode[] = [];
      private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();
      constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
        this.nodeType = nodeType;
        this.nodeName = nodeName;
        this.ownerDocument = ownerDocument;
      }
      get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
      }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
        for (const c of this.childNodes) c.parentNode = this;
      }
      appendChild<T extends FakeNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
        if (!ref) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        child.parentNode = this;
        if (idx < 0) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
        return child;
      }
      removeChild<T extends FakeNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      }
      invokeListeners(type: string, capture: boolean, ev: Record<string, unknown>): void {
        for (const entry of [...(this.listeners.get(type) ?? [])]) {
          if (entry.capture === capture) entry.fn(ev);
        }
      }
      dispatch(type: string, extra: Record<string, unknown> = {}): void {
        const chain: FakeNode[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
        let stopped = false;
        const ev: Record<string, unknown> = {
          type,
          bubbles: extra.bubbles ?? true,
          cancelable: true,
          defaultPrevented: false,
          target: this,
          srcElement: this,
          currentTarget: null,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
          ...extra,
        };
        for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
          ev.currentTarget = chain[i];
          chain[i].invokeListeners(type, true, ev);
        }
        for (let i = 0; i < chain.length && !stopped; i += 1) {
          ev.currentTarget = chain[i];
          chain[i].invokeListeners(type, false, ev);
        }
      }
    }
    class FakeText extends FakeNode {
      nodeValue: string;
      constructor(value: string, ownerDocument: FakeDocument) {
        super(3, '#text', ownerDocument);
        this.nodeValue = value;
      }
      override get textContent(): string {
        return this.nodeValue;
      }
      override set textContent(v: string) {
        this.nodeValue = String(v);
      }
    }
    class FakeElement extends FakeNode {
      readonly tagName: string;
      className = '';
      type = '';
      oninput: unknown = null;
      onchange: unknown = null;
      disabled = false;
      private _selected = false;
      private _value = '';
      readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
      private attrs = new Map<string, string>();
      constructor(tag: string, ownerDocument: FakeDocument) {
        const norm = tag.toUpperCase();
        super(1, norm, ownerDocument);
        this.tagName = norm;
        this.type = norm === 'INPUT' ? 'text' : '';
      }
      get selected(): boolean {
        return this._selected;
      }
      set selected(v: boolean) {
        const next = Boolean(v);
        this._selected = next;
        if (next && this.tagName === 'OPTION' && this.parentNode instanceof FakeElement && this.parentNode.tagName === 'SELECT') {
          for (const sib of this.parentNode.options) {
            if (sib !== this) sib._selected = false;
          }
        }
      }
      get value(): string {
        if (this.tagName === 'SELECT') {
          const sel = this.options.find((o) => o.selected);
          return sel ? sel._value : (this.options[0]?._value ?? this._value);
        }
        return this._value;
      }
      set value(v: string) {
        const s = String(v);
        this._value = s;
        if (this.tagName === 'SELECT') {
          for (const opt of this.options) {
            opt.selected = opt._value === s;
          }
        }
      }
      get options(): FakeElement[] {
        return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
      }
      setAttribute(name: string, v: string): void {
        const s = String(v);
        this.attrs.set(name, s);
        if (name === 'class') this.className = s;
        else if (name === 'value') this._value = s;
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      removeAttribute(name: string): void {
        this.attrs.delete(name);
      }
      queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (n: FakeNode) => {
          if (n instanceof FakeElement && pred(n)) out.push(n);
          for (const c of n.childNodes) walk(c);
        };
        walk(this);
        return out;
      }
    }
    class FakeDocument extends FakeNode {
      readonly body: FakeElement;
      readonly documentElement: FakeElement;
      activeElement: FakeElement | null = null;
      oninput: unknown = null;
      onchange: unknown = null;
      readonly winListeners = new Map<string, Listener[]>();
      readonly defaultView: Record<string, unknown>;
      constructor() {
        super(9, '#document', null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.documentElement = new FakeElement('html', this);
        this.body = new FakeElement('body', this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
        this.defaultView = {
          document: this,
          HTMLElement: FakeElement,
          HTMLInputElement: FakeElement,
          HTMLIFrameElement: FakeIFrameElement,
          addEventListener: (type: string, fn: Listener) => {
            const l = this.winListeners.get(type) ?? [];
            l.push(fn);
            this.winListeners.set(type, l);
          },
          removeEventListener: (type: string, fn: Listener) => {
            const l = this.winListeners.get(type);
            if (!l) return;
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
          },
        };
      }
      createElement(tag: string): FakeElement {
        return new FakeElement(tag, this);
      }
      createElementNS(_ns: string, tag: string): FakeElement {
        return new FakeElement(tag, this);
      }
      createTextNode(text: string): FakeText {
        return new FakeText(text, this);
      }
    }

    const g = globalThis as Record<string, unknown>;
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    let liveSource = COMMENTED_TOPO.replace(/^topology: pod-east$/m, '');
    let liveSel: TopoSelection | undefined = undefined;

    const renderNow = () => {
      const v = parseVirtual(liveSource);
      const hw = topoHardware(lib, v);
      root.render(
        <TopoInspector
          lib={lib}
          topoName="Fallback Topo Name"
          source={liveSource}
          virtual={v}
          hardware={hw}
          selection={liveSel}
          onSelect={(next) => {
            liveSel = next;
            renderNow();
          }}
          onSource={(next) => {
            liveSource = next;
            renderNow();
          }}
        />,
      );
    };

    try {
      act(() => renderNow());

      // 1. Idle state (`selection === undefined`) shows `DC spec`, placeholder falls back to `topoName` when `virtual.name` is empty:
      const dcIdInput = () => container.queryAll((el) => el.getAttribute('aria-label') === 'DC id')[0]!;
      expect(container.textContent).toContain('DC spec');
      expect(dcIdInput().getAttribute('placeholder')).toBe('Fallback Topo Name');

      const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      const commitDraft = (ariaLabel: string, nextVal: string) => {
        const input = container.queryAll((el) => el.getAttribute('aria-label') === ariaLabel)[0]!;
        doc.activeElement = input;
        act(() => {
          nativeValueSetter.call(input, nextVal);
          input.dispatch('input', { bubbles: true });
        });
        doc.activeElement = null;
        act(() => {
          input.dispatch('focusout', { bubbles: true });
        });
      };

      // Editing out of order still writes keys in `DC_KEYS` order (`id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw`):
      commitDraft('Row blocks', '4');
      commitDraft('Rows / block', '10');
      commitDraft('Tiles / row', '40');
      commitDraft('Row power (kW)', '750');
      commitDraft('Colo power (kW)', '30000');
      commitDraft('Colo columns', '8');
      commitDraft('DC id', 'dc-south-1');
      commitDraft('Colo rows', '4');

      expect(liveSource.slice(liveSource.indexOf('dc:'), liveSource.indexOf('device_set_groups:'))).toBe(
        `dc:\n  id: dc-south-1\n  colo_rows: 4\n  colo_columns: 8\n  colo_power_kw: 30000\n  row_blocks: 4\n  rows_per_block: 10\n  tiles_per_row: 40\n  row_power_kw: 750\n`,
      );
      expect(parseVirtual(liveSource).dc).toEqual({
        id: 'dc-south-1',
        coloRows: 4,
        coloColumns: 8,
        coloPowerKw: 30000,
        rowBlocks: 4,
        rowsPerBlock: 10,
        tilesPerRow: 40,
        rowPowerKw: 750,
      });
      const summaryEl = () => container.queryAll((el) => el.getAttribute('aria-label') === 'DC summary')[0]!;
      expect(summaryEl().textContent).toBe(
        '4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC',
      );

      // Invalid `Colo rows` / `Colo columns` / `Colo power (kW)` inputs revert on blur without mutating YAML:
      commitDraft('Colo rows', '0');
      commitDraft('Colo columns', '1.5');
      commitDraft('Colo power (kW)', '-10');
      expect(container.queryAll((el) => el.getAttribute('aria-label') === 'Colo rows')[0]!.value).toBe('4');
      expect(container.queryAll((el) => el.getAttribute('aria-label') === 'Colo columns')[0]!.value).toBe('8');
      expect(container.queryAll((el) => el.getAttribute('aria-label') === 'Colo power (kW)')[0]!.value).toBe('30000');

      // Clearing `Colo rows`, `Colo columns`, and `Colo power (kW)` removes those keys cleanly while keeping the remaining `dc:` keys in order:
      commitDraft('Colo rows', '');
      expect(parseVirtual(liveSource).problems.map((p) => p.message)).toEqual([
        'dc.colo_rows and dc.colo_columns go together',
      ]);
      commitDraft('Colo columns', '   ');
      expect(parseVirtual(liveSource).problems).toEqual([]);
      commitDraft('Colo power (kW)', '   ');
      expect(liveSource.slice(liveSource.indexOf('dc:'), liveSource.indexOf('device_set_groups:'))).toBe(
        `dc:\n  id: dc-south-1\n  row_blocks: 4\n  rows_per_block: 10\n  tiles_per_row: 40\n  row_power_kw: 750\n`,
      );
      expect(parseVirtual(liveSource).dc).toEqual({
        id: 'dc-south-1',
        rowBlocks: 4,
        rowsPerBlock: 10,
        tilesPerRow: 40,
        rowPowerKw: 750,
      });
      expect(summaryEl().textContent).toBe('40 rows × 40 tiles per colo · 30,000 kW per colo');

      // 2. Selecting a group switches `TopoInspector` to `GroupPanel`, round-trips `Row position` edits losslessly, and clicking `Deselect` (`✕`) returns to `DC spec`:
      const beforeGroupEdits = liveSource;
      liveSel = { kind: 'group', name: 'server' };
      act(() => renderNow());
      expect(container.textContent).toContain('Device set group');
      expect(container.textContent).not.toContain('DC spec');

      const rowPosSelect = () => container.queryAll((el) => el.getAttribute('aria-label') === 'Row position')[0]!;
      expect(rowPosSelect().value).toBe('');

      act(() => {
        nativeValueSetter.call(rowPosSelect(), 'ends');
        rowPosSelect().dispatch('change', { bubbles: true });
      });
      expect(parseVirtual(liveSource).groups.find((g) => g.name === 'server')?.rowPosition).toBe('ends');
      expect(rowPosSelect().value).toBe('ends');

      // Clearing explicit `row_position: center` or `ends` back to default (`""`) removes `row_position` and restores YAML verbatim:
      liveSource = setGroupField(liveSource, 'server', ['row_position'], 'center');
      act(() => renderNow());
      expect(rowPosSelect().value).toBe('center');
      act(() => {
        nativeValueSetter.call(rowPosSelect(), '');
        rowPosSelect().dispatch('change', { bubbles: true });
      });
      expect(liveSource).toBe(beforeGroupEdits);
      expect(rowPosSelect().value).toBe('');

      // Invalid `row_position` in raw YAML surfaces in the `<select>` and can be fixed directly from the dropdown:
      liveSource = beforeGroupEdits.replace('    role: server         # compute nodes\n', '    role: server         # compute nodes\n    row_position: bogus\n');
      act(() => renderNow());
      expect(rowPosSelect().value).toBe('bogus');
      expect(rowPosSelect().options.map((o) => o.textContent)).toContain('bogus (invalid — must be center or ends)');
      act(() => {
        nativeValueSetter.call(rowPosSelect(), '');
        rowPosSelect().dispatch('change', { bubbles: true });
      });
      expect(liveSource).toBe(beforeGroupEdits);
      expect(parseVirtual(liveSource).problems).toEqual([]);

      const deselectGroupBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Deselect')[0]!;
      act(() => {
        deselectGroupBtn.dispatch('click', { bubbles: true });
      });
      expect(liveSel).toBeUndefined();
      expect(container.textContent).toContain('DC spec');

      // 3. Selecting a link switches `TopoInspector` to `LinkPanel`; pressing `Escape` returns to `DC spec`:
      liveSel = { kind: 'link', index: 0 };
      act(() => renderNow());
      expect(container.textContent).toContain('Link');
      expect(container.textContent).not.toContain('DC spec');

      act(() => {
        for (const fn of doc.winListeners.get('keydown') ?? []) {
          fn({ key: 'Escape', target: doc.body });
        }
      });
      expect(liveSel).toBeUndefined();
      expect(container.textContent).toContain('DC spec');

      // 4. Deleting the currently selected group in YAML auto-clears stale `selection` via `onSelect(undefined)` and shows `DC spec`:
      liveSel = { kind: 'group', name: 't0' };
      act(() => renderNow());
      expect(container.textContent).toContain('Device set group');

      liveSource = deleteGroup(liveSource, 't0');
      act(() => renderNow());
      expect(liveSel).toBeUndefined();
      expect(container.textContent).toContain('DC spec');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete g.document;
      delete g.window;
      delete g.HTMLElement;
      delete g.HTMLInputElement;
      delete g.HTMLIFrameElement;
      delete g.IS_REACT_ACT_ENVIRONMENT;
    }
  });
});
