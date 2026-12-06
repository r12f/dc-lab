import { describe, expect, it } from 'vitest';
import { DC_EDIT_ORDER } from './edit';
import { DC_KEYS, GROUP_KEYS, parseVirtual, type DcSpec } from './virtual';

const BASE_TOPO = `schema: dc-lab/topology@1
name: pod-east
device_set_groups:
  server:
    role: server
    count: 32
    partitions:
      - { key: su, count: 2 }
    ports:
      nic: p{1-4}
  t0:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 2, per: su }
    ports:
      down: p{1-32}
`;

describe('parseVirtual dc spec, rack_design, and row_position', () => {
  it('parses and validates dc floorplan fields while rejecting dc.colos and half-set grids', () => {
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

    const noDc = parseVirtual(BASE_TOPO);
    expect(noDc.problems).toEqual([]);
    expect(noDc.dc).toBeUndefined();

    const legacyDcYaml = `schema: dc-lab/topology@1
name: hall-1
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

    const fullDcYaml = `schema: dc-lab/topology@1
name: dc-campus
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

    const quotedNumeric = parseVirtual(
      `dc: { colo_rows: "2", colo_columns: "3", colo_power_kw: "12500.75", row_blocks: "3", rows_per_block: 2, tiles_per_row: 12, row_power_kw: 180 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
    );
    expect(quotedNumeric.problems).toEqual([]);
    expect(quotedNumeric.dc).toEqual({
      coloRows: 2,
      coloColumns: 3,
      coloPowerKw: 12500.75,
      rowBlocks: 3,
      rowsPerBlock: 2,
      tilesPerRow: 12,
      rowPowerKw: 180,
    });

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
      const res = parseVirtual(
        `dc:\n  colo_power_kw: ${badColoKw}\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`,
      );
      expect(res.problems.map((p) => p.message)).toEqual(['dc.colo_power_kw: must be a positive number (> 0)']);
      expect(res.dc?.coloPowerKw).toBeUndefined();
    }
  });

  it('parses group.rack_design and rejects blank or non-string values', () => {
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

    const emptyRackYaml = parseVirtual(
      `device_set_groups:\n  a:\n    role: tor\n    count: 1\n    rack_design: ""\n    ports: { p: e1 }\n  b:\n    role: tor\n    count: 1\n    rack_design: [bad]\n    ports: { p: e1 }\n`,
    );
    expect(emptyRackYaml.problems.map((p) => p.message)).toEqual([
      'group a: rack_design must not be empty',
      'group b: rack_design must be a string',
    ]);
  });

  it('parses and validates group.row_position across omitted, valid, and invalid values', () => {
    const omitted = parseVirtual(BASE_TOPO);
    expect(omitted.problems).toEqual([]);
    for (const g of omitted.groups) {
      expect(g.rowPosition).toBeUndefined();
      expect(Object.hasOwn(g, 'rowPosition')).toBe(false);
    }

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
});
