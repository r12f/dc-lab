import { describe, expect, it } from 'vitest';
import {
  readPartitionSizesEntries,
  renameGroup,
  renamePartition,
  setDcField,
  setDcId,
  setGroupField,
  setPartitionSizes,
  setPartitionSplit,
  setPhysicalTopoSections,
  topoDoc,
  type GeneratedDeviceLabel,
  type GeneratedGroupMapping,
} from './edit';
import { parseVirtual } from './virtual';

const COMMENTED_TOPO = `# Cluster header comment
schema: dc-lab/topology@1
name: pod-east

# Group definitions
device_set_groups:
  server:
    role: server         # compute nodes
    count: 32
    partitions:
      - { key: su, count: 2 }   # two scale units
    device_type: gpu-node
    ports:
      nic: { ports: "be{1-4}", optic: osfp-800g-dr8 }  # backend NICs

  t0:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 2, per: su }
    device_type: sw-osfp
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

describe('topology lossless YAML editors', () => {
  it('round-trips setDcField, setDcId, setGroupField for rack_design/row_position, and setPhysicalTopoSections without disturbing comments', () => {
    let s = setDcField(COMMENTED_TOPO, 'tiles_per_row', 16);
    s = setDcField(s, 'row_power_kw', 195.5);
    s = setDcField(s, 'colo_power_kw', 30000);
    s = setDcField(s, 'id', 'dc-hall-a');
    s = setDcField(s, 'colo_columns', 8);
    s = setDcField(s, 'row_blocks', 2);
    s = setDcField(s, 'colo_rows', 4);
    s = setDcField(s, 'rows_per_block', 4);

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

    const updatedId = setDcId(COMMENTED_TOPO, 'dc-west-2');
    expect(parseVirtual(updatedId).dc).toEqual({ id: 'dc-west-2' });
    const clearedId = setDcId(updatedId, '   ');
    expect(parseVirtual(clearedId).dc).toBeUndefined();
    expect(clearedId).not.toContain('\ndc:');

    const flowBase = `schema: dc-lab/topology@1\nname: pod-flow\ndc: { id: dc1, row_blocks: 4, tiles_per_row: 40 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`;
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

    const withRack = setGroupField(COMMENTED_TOPO, 'server', ['rack_design'], 'gpu-rack-16');
    expect(withRack).toContain('    device_type: gpu-node\n    rack_design: gpu-rack-16\n    ports:\n');
    const withRackAndRowPos = setGroupField(withRack, 'server', ['row_position'], '  ends  ');
    expect(withRackAndRowPos).toContain(
      '    device_type: gpu-node\n    rack_design: gpu-rack-16\n    row_position: ends\n    ports:\n',
    );
    expect(parseVirtual(withRackAndRowPos).groups.find((g) => g.name === 'server')?.rowPosition).toBe('ends');
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], '   ')).toBe(withRack);
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], undefined)).toBe(withRack);
    expect(setGroupField(withRack, 'server', ['rack_design'], '')).toBe(COMMENTED_TOPO);

    const rowPosWithoutRack = setGroupField(COMMENTED_TOPO, 't0', ['row_position'], 'ends');
    expect(rowPosWithoutRack).toContain('    device_type: sw-osfp\n    row_position: ends\n    ports:\n');
    expect(setGroupField(rowPosWithoutRack, 't0', ['row_position'], '')).toBe(COMMENTED_TOPO);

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
    expect(withPhysical.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    expect(parseVirtual(withPhysical).problems).toEqual([]);

    const parsedDoc = topoDoc(withPhysical);
    expect(parsedDoc.device_labels).toEqual(deviceLabels);
    expect(parsedDoc.mapping).toEqual(mapping);

    expect(setPhysicalTopoSections(withPhysical, { deviceLabels, mapping })).toBe(withPhysical);

    const updatedMapping: GeneratedGroupMapping[] = [
      {
        group: 'server',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}' } }],
      },
    ];
    const replaced = setPhysicalTopoSections(withPhysical, { deviceLabels: [deviceLabels[0]!], mapping: updatedMapping });
    expect(replaced.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    const replacedDoc = topoDoc(replaced);
    expect(replacedDoc.device_labels).toEqual([deviceLabels[0]]);
    expect(replacedDoc.mapping).toEqual(updatedMapping);

    const renamedPart = renamePartition(withPhysical, 't0', 0, 'pod');
    expect(renamedPart).toContain('set_keys: { pod: "${label.su}", plane: "${set.pod.index}" }');
    const renamedGrp = renameGroup(renamedPart, 't0', 'leaf_tor');
    expect(renamedGrp).toContain('  - group: leaf_tor\n');

    expect(setPhysicalTopoSections(withPhysical, {})).toBe(COMMENTED_TOPO);
  });

  it('preserves comma-range keys, block-map partition comments, and CRLF line endings across sizes and split edits', () => {
    const blockYaml = `device_set_groups:
  server:
    role: server
    count: 270
    partitions:
      - key: zone      # zone key
        count: 5
        per: region    # parent key
    ports:
      nic: p1
`;
    const crlfBlock = blockYaml.replace(/\n/g, '\r\n');
    const unevenBlock = setPartitionSplit(crlfBlock, 'server', 0, {
      kind: 'sizes',
      entries: [
        ['1-3,7', 54],
        ['east', 54],
      ],
    });
    expect(unevenBlock).toContain('\r\n');
    expect(unevenBlock).toContain(
      '      - key: zone      # zone key\r\n        sizes: { "1-3,7": 54, east: 54 }\r\n        per: region    # parent key\r\n',
    );
    expect(readPartitionSizesEntries(unevenBlock, 'server', 0)).toEqual([
      ['1-3,7', 54],
      ['east', 54],
    ]);

    const updatedSizesBlock = setPartitionSizes(unevenBlock, 'server', 0, [
      ['1-4', 54],
      ['5', 54],
    ]);
    expect(readPartitionSizesEntries(updatedSizesBlock, 'server', 0)).toEqual([
      ['1-4', 54],
      ['5', 54],
    ]);

    const restoredBlock = setPartitionSplit(updatedSizesBlock, 'server', 0, { kind: 'count', count: 5 });
    expect(restoredBlock).toBe(crlfBlock);

    const chainedUneven = `device_set_groups:
  server:
    role: server
    count: 144
    partitions:
      - { key: su, count: 2 }
      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: su }
    ports:
      nic: p1
`;
    const renamed = renamePartition(chainedUneven, 'server', 0, 'pod');
    expect(renamed).toContain(
      '      - { key: pod, count: 2 }\n      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: pod }\n',
    );
    expect(readPartitionSizesEntries(renamed, 'server', 1)).toEqual([
      ['1-2', 27],
      ['3', 18],
    ]);
    expect(parseVirtual(renamed).problems).toEqual([]);
  });
});
