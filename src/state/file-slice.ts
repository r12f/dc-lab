import type { StateCreator } from 'zustand';
import { BUILTIN_CATALOG } from '../catalog';
import { GENERIC_SUFFIX } from '../domain/items/types';
import {
  newProjectFolder,
  resolveFolderItemFile,
  type FolderSection,
  type ProjectFolder,
} from '../domain/project/folder';
import type { Project } from '../domain/project/types';
import type { FileRef, FolderRef } from '../io/file-gateway';

/** The folder (or read-only snapshot) the project is bound to (not persisted: handles do not survive reloads). */
export interface FileSlice {
  file?: FileRef;
  /** Folder manifest, matched files, and item -> file index (`undefined` after opening a legacy `project@1` or item JSON). */
  folder?: ProjectFolder;
  /** On-disk `lastModified` of `main.dclab.json` when the folder was loaded or last saved. */
  manifestLastModified?: number;
  /** Baseline clean project snapshot (initial empty project, or last opened / saved project); differs from `project` when dirty. */
  savedProject?: unknown;
  bindFile(
    file: FileRef | undefined,
    savedProject: unknown,
    folder?: ProjectFolder,
    manifestLastModified?: number,
  ): void;
}

type BuiltinCatalogSection = 'devices' | 'optics' | 'cables' | 'rack_frames';
type BuiltinCatalogKey = 'devices' | 'optics' | 'cableMedia' | 'racks';

const BUILTIN_SECTION_KEY: Readonly<Record<BuiltinCatalogSection, BuiltinCatalogKey>> = {
  devices: 'devices',
  optics: 'optics',
  cables: 'cableMedia',
  rack_frames: 'racks',
};

function isBuiltinCatalogSection(section: FolderSection): section is BuiltinCatalogSection {
  return Object.hasOwn(BUILTIN_SECTION_KEY, section);
}

function isBuiltinItemInProject(
  project: Project | undefined,
  section: FolderSection,
  itemId: string,
): boolean {
  if (isBuiltinCatalogSection(section)) {
    const listKey = BUILTIN_SECTION_KEY[section];
    if (project && project[listKey].some((i) => i.id === itemId)) return false;
    return BUILTIN_CATALOG[listKey].some((i) => i.id === itemId);
  }
  if (section === 'items' && itemId.endsWith(GENERIC_SUFFIX)) {
    if (project?.variants.some((v) => v.id === itemId)) return false;
    const ownerId = itemId.slice(0, -GENERIC_SUFFIX.length);
    return (
      isBuiltinItemInProject(project, 'devices', ownerId) ||
      isBuiltinItemInProject(project, 'optics', ownerId) ||
      isBuiltinItemInProject(project, 'cables', ownerId) ||
      isBuiltinItemInProject(project, 'rack_frames', ownerId)
    );
  }
  return false;
}

export function isFolderBound(
  state: Pick<FileSlice, 'file' | 'folder'>,
): state is Pick<FileSlice, 'file' | 'folder'> & { file: FolderRef; folder: ProjectFolder } {
  return Boolean(
    state.folder &&
      state.file &&
      (state.file as Partial<FolderRef>).kind === 'directory',
  );
}

/**
 * Selects the display value for an item's `Source:` inspector line:
 * - `'Built-in'` for built-in catalog items;
 * - `'Not saved yet'` when the project is not bound to a folder;
 * - `'<path>'` when `itemId` is saved in a file of the bound folder;
 * - `'<target> (new)'` when `itemId` has not been saved to the bound folder yet.
 */
export function selectItemSource(
  state: Pick<FileSlice, 'file' | 'folder'> & { readonly project?: Project },
  section: FolderSection,
  itemId: string,
  builtin?: boolean,
): string {
  const isBuiltin = builtin ?? isBuiltinItemInProject(state.project, section, itemId);
  if (isBuiltin) return 'Built-in';
  if (!isFolderBound(state)) return 'Not saved yet';
  const resolved = resolveFolderItemFile(state.folder, section, itemId);
  return resolved.isNew ? `${resolved.path} (new)` : resolved.path;
}

export const createFileSlice: StateCreator<FileSlice, [], [], FileSlice> = (set) => ({
  file: undefined,
  folder: newProjectFolder().folder,
  manifestLastModified: undefined,
  savedProject: undefined,
  bindFile: (file, savedProject, folder, manifestLastModified) =>
    set({ file, savedProject, folder, manifestLastModified }),
});
