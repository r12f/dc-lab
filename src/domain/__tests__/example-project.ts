import {
  compareFolderPaths,
  loadProjectFolder,
  PROJECT_FOLDER_ENTRIES,
  type FolderFileRead,
  type LoadedProjectFolder,
  type ProjectDirectory,
} from '../project/folder';
import type { Project } from '../project/types';

export const RAIL_EXAMPLE_FOLDER = 'rail-32plane-512su-8x100g';

const RAW_EXAMPLES = import.meta.glob('../../../examples/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** All raw files under `examples/`, keyed by path relative to `examples/` in code-point order. */
export const EXAMPLE_FILES_BY_REL_PATH: ReadonlyMap<string, string> = new Map(
  Object.entries(RAW_EXAMPLES)
    .map(([p, raw]) => [p.replace(/^.*\/examples\//, ''), raw] as const)
    .sort(([a], [b]) => compareFolderPaths(a, b)),
);

function isReadonlyMap(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): files is ReadonlyMap<string, string> {
  return files instanceof Map;
}

/** Builds an in-memory `ProjectDirectory` from a relative `path -> raw text` map. */
export function createRawDirectory(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): ProjectDirectory {
  const entries = isReadonlyMap(files) ? new Map(files) : new Map(Object.entries(files));
  const paths = [...entries.keys()];
  return {
    async list(): Promise<readonly string[]> {
      return paths;
    },
    async read(path: string): Promise<FolderFileRead> {
      const text = entries.get(path);
      if (text === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return { text, lastModified: 0 };
    },
  };
}

/** Lists every `examples/<name>` folder that contains `main.dclab.yaml` or `main.dclab.json`, in code-point order. */
export function listExampleFolders(): string[] {
  const folders = new Set<string>();
  for (const relPath of EXAMPLE_FILES_BY_REL_PATH.keys()) {
    for (const entry of PROJECT_FOLDER_ENTRIES) {
      const suffix = `/${entry}`;
      if (!relPath.endsWith(suffix)) continue;
      const folderName = relPath.slice(0, -suffix.length);
      if (folderName.length > 0 && !folderName.includes('/')) {
        folders.add(folderName);
      }
    }
  }
  return [...folders].sort(compareFolderPaths);
}

/** Builds an in-memory `ProjectDirectory` for `examples/<folderName>/` from the raw glob. */
export function exampleProjectDirectory(folderName = RAIL_EXAMPLE_FOLDER): ProjectDirectory {
  const prefix = `${folderName}/`;
  const folderFiles = new Map<string, string>();
  for (const [relPath, text] of EXAMPLE_FILES_BY_REL_PATH) {
    if (relPath.startsWith(prefix)) {
      folderFiles.set(relPath.slice(prefix.length), text);
    }
  }
  if (folderFiles.size === 0) {
    throw new Error(`Example project folder not found: examples/${folderName}`);
  }
  return createRawDirectory(folderFiles);
}

/** Loads `examples/<folderName>/` via `loadProjectFolder` over the in-memory glob directory. */
export async function loadExampleFolder(
  folderName = RAIL_EXAMPLE_FOLDER,
): Promise<LoadedProjectFolder> {
  return loadProjectFolder(exampleProjectDirectory(folderName));
}

/** Loads a `ProjectDirectory` via `loadProjectFolder` and throws if any folder problem was reported. */
export async function loadProjectFromDirectory(
  dir: ProjectDirectory,
  label = 'project folder',
): Promise<Project> {
  const { project, problems } = await loadProjectFolder(dir);
  if (problems.length > 0) {
    const summary = problems.map((p) => p.message).join('; ');
    throw new Error(`Failed to load ${label}: ${summary}`);
  }
  return project;
}

/** Loads `examples/<folderName>/` and throws if any folder problem was reported. */
export async function loadExampleProject(folderName = RAIL_EXAMPLE_FOLDER): Promise<Project> {
  return loadProjectFromDirectory(exampleProjectDirectory(folderName), `examples/${folderName}`);
}
