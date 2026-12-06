import { describe, expect, it } from 'vitest';
import {
  RAIL_EXAMPLE_FOLDER,
  createRawDirectory,
  exampleProjectDirectory,
  listExampleFolders,
  loadExampleFolder,
  loadExampleProject,
  loadProjectFromDirectory,
} from './examples';

describe('example project loader', () => {
  it('lists and loads examples/rail-32plane-512su-8x100g with zero folder problems', async () => {
    expect(listExampleFolders()).toContain(RAIL_EXAMPLE_FOLDER);

    const loaded = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project.devices.length).toBeGreaterThan(0);
    expect(loaded.project.topologies.some((t) => t.id === RAIL_EXAMPLE_FOLDER)).toBe(true);

    const project = await loadExampleProject(RAIL_EXAMPLE_FOLDER);
    expect(project.name).toBe(loaded.project.name);
    expect(project.rackDesigns.length).toBeGreaterThan(0);
  });

  it('rejects missing example folders and missing raw files clearly', async () => {
    expect(() => exampleProjectDirectory('no-such-example')).toThrow('Example project folder not found');

    const dir = createRawDirectory({ 'a.txt': 'hello' });
    expect(await dir.list()).toEqual(['a.txt']);
    expect((await dir.read('a.txt')).text).toBe('hello');
    await expect(dir.read('missing.txt')).rejects.toThrow('ENOENT: missing.txt');

    const brokenDir = createRawDirectory({ 'main.dclab.json': '{}\n' });
    await expect(loadProjectFromDirectory(brokenDir, 'examples/broken')).rejects.toThrow(
      'Failed to load examples/broken: main.dclab.json: expected schema "dc-lab/project@2"',
    );
  });
});
