import { describe, expect, it } from 'vitest';
import { createRawDirectory, loadExampleFolder, RAIL_EXAMPLE_FOLDER } from '../../test/examples';
import { parseVirtual, TOPOLOGY_SCHEMA, topologyBom, topologyName, topologyView } from '../topo/virtual';
import { loadProjectFolder, planFolderSave, PROJECT_FOLDER_ENTRY, PROJECT_FOLDER_SCHEMA } from './folder';
import { parseOpenedFile, serializeProject } from './serializer';
import { PROJECT_SCHEMA } from './types';

describe('legacy topology migration across project@1 files and project@2 folders', () => {
  it('migrates legacy project@1 and project@2 topologies losslessly into source and strips legacy object fields', async () => {
    const legacySource = [
      '# Top comment preserved',
      'topology: old-header-name # keep header comment',
      'version: 1 # keep version comment',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 2',
      '    ports:',
      '      nic: p{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 1',
      '    ports:',
      '      down: p{1-2}',
      '',
      'topo:',
      '  - name: s-t',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');

    const legacyProject1 = {
      schema: PROJECT_SCHEMA,
      name: 'Legacy Single-File Project',
      topologies: [
        {
          schema: TOPOLOGY_SCHEMA,
          id: 'fabric-east',
          name: 'Display Name Wins',
          source: legacySource,
          view: {
            offsets: { server: { dx: 80, dy: 40 }, ghost_deleted: { dx: 10, dy: 10 } },
            collapsed: ['t0', 'ghost_deleted'],
          },
          bom: {
            devices: { server: 'old-dev' },
            optics: { 'server.nic': 'old-opt' },
            items: { 'sw-800g': 'acme-sw-v1' },
          },
        },
      ],
    };

    const opened = parseOpenedFile(JSON.stringify(legacyProject1));
    expect(opened.kind).toBe('project');
    const migrated1 = opened.project.topologies[0]!;
    expect(Object.keys(migrated1).sort()).toEqual(['id', 'source']);
    expect(migrated1.id).toBe('fabric-east');
    expect(topologyName(migrated1.source)).toBe('Display Name Wins');
    expect(topologyView(migrated1.source)).toEqual({
      offsets: { server: { dx: 80, dy: 40 } },
      collapsed: ['t0'],
    });
    expect(topologyBom(migrated1.source)).toEqual({
      items: { 'sw-800g': 'acme-sw-v1' },
    });
    expect(migrated1.source).toContain('# Top comment preserved');
    expect(migrated1.source).toContain('schema: dc-lab/topology@1 # keep version comment');
    expect(migrated1.source).toContain('name: Display Name Wins # keep header comment');
    expect(migrated1.source).not.toMatch(/^topology:/m);
    expect(migrated1.source).not.toMatch(/^version:/m);
    expect(parseVirtual(migrated1.source, migrated1.id).problems).toEqual([]);

    const serialized1 = JSON.parse(serializeProject(opened.project));
    expect(Object.keys(serialized1.topologies[0]).sort()).toEqual(['id', 'source']);

    const legacyDir = createRawDirectory({
      [PROJECT_FOLDER_ENTRY]: JSON.stringify({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy Folder Project',
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.json' }],
      }),
      'topologies/default.json': JSON.stringify([legacyProject1.topologies[0]]),
    });
    const loadedFolder = await loadProjectFolder(legacyDir);
    expect(loadedFolder.problems).toEqual([]);
    const migrated2 = loadedFolder.project.topologies[0]!;
    expect(Object.keys(migrated2).sort()).toEqual(['id', 'source']);
    expect(migrated2).toEqual(migrated1);

    const rail = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(rail.problems).toEqual([]);
    const railTopo = rail.project.topologies[0]!;
    expect(Object.keys(railTopo).sort()).toEqual(['id', 'source']);
    expect(rail.folder.itemFiles.topologies[railTopo.id]).toBe('topologies/rail-32plane-512su-8x100g.yaml');
    expect(planFolderSave(rail.folder, rail.project)).toEqual({ writes: [], deletes: [] });
    const railV = parseVirtual(railTopo.source, railTopo.id);
    expect(railV.problems).toEqual([]);
    expect(railV.id).toBe('rail-32plane-512su-8x100g');
    expect(railV.name).toBe('rail-32plane-512su-8x100g');
  });
});
