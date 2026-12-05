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
  /** On-disk `lastModified` of the entry manifest (`main.dclab.yaml` or `main.dclab.json`) when the folder was loaded or last saved. */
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

export type CatalogFolderSection = 'devices' | 'optics' | 'cables' | 'rack_frames';
type BuiltinCatalogKey = 'devices' | 'optics' | 'cableMedia' | 'racks';

const CATALOG_FOLDER_SECTIONS = [
  'devices',
  'optics',
  'cables',
  'rack_frames',
] as const satisfies readonly CatalogFolderSection[];

const BUILTIN_SECTION_KEY: Readonly<Record<CatalogFolderSection, BuiltinCatalogKey>> = {
  devices: 'devices',
  optics: 'optics',
  cables: 'cableMedia',
  rack_frames: 'racks',
};

function isCatalogFolderSection(section: FolderSection): section is CatalogFolderSection {
  return Object.hasOwn(BUILTIN_SECTION_KEY, section);
}

function isBuiltinItemInProject(
  project: Project | undefined,
  section: FolderSection,
  itemId: string,
): boolean {
  if (!isCatalogFolderSection(section)) return false;
  const listKey = BUILTIN_SECTION_KEY[section];
  if (project && project[listKey].some((i) => i.id === itemId)) return false;
  return BUILTIN_CATALOG[listKey].some((i) => i.id === itemId);
}

function hasOwnerInSection(
  project: Project | undefined,
  folder: ProjectFolder | undefined,
  section: CatalogFolderSection,
  ownerId: string,
): boolean {
  const listKey = BUILTIN_SECTION_KEY[section];
  if (project) {
    return (
      project[listKey].some((i) => i.id === ownerId) ||
      BUILTIN_CATALOG[listKey].some((i) => i.id === ownerId)
    );
  }
  return (
    Boolean(folder && Object.hasOwn(folder.itemFiles[section], ownerId)) ||
    BUILTIN_CATALOG[listKey].some((i) => i.id === ownerId)
  );
}

function resolveSynthesizedGenericOwner(
  project: Project | undefined,
  folder: ProjectFolder | undefined,
  itemId: string,
  ownerSection?: CatalogFolderSection,
): { readonly section: CatalogFolderSection; readonly itemId: string } | undefined {
  if (!itemId.endsWith(GENERIC_SUFFIX)) return undefined;
  const ownerId = itemId.slice(0, -GENERIC_SUFFIX.length);
  if (ownerId.length === 0) return undefined;
  if (project) {
    if (project.variants.some((v) => v.id === itemId)) return undefined;
  } else if (folder && Object.hasOwn(folder.itemFiles.items, itemId)) {
    return undefined;
  }
  if (ownerSection && hasOwnerInSection(project, folder, ownerSection, ownerId)) {
    return { section: ownerSection, itemId: ownerId };
  }
  if (project) {
    for (const sec of CATALOG_FOLDER_SECTIONS) {
      if (project[BUILTIN_SECTION_KEY[sec]].some((i) => i.id === ownerId)) {
        return { section: sec, itemId: ownerId };
      }
    }
  } else if (folder) {
    for (const sec of CATALOG_FOLDER_SECTIONS) {
      if (Object.hasOwn(folder.itemFiles[sec], ownerId)) {
        return { section: sec, itemId: ownerId };
      }
    }
  }
  for (const sec of CATALOG_FOLDER_SECTIONS) {
    if (BUILTIN_CATALOG[BUILTIN_SECTION_KEY[sec]].some((i) => i.id === ownerId)) {
      return { section: sec, itemId: ownerId };
    }
  }
  return undefined;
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
 * - synthesized `Generic` items (`<itemId>--generic` not saved in `project.variants`) resolve to
 *   their parent catalog item type's source;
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
  ownerSection?: CatalogFolderSection,
): string {
  if (builtin) return 'Built-in';
  const genericOwner =
    section === 'items'
      ? resolveSynthesizedGenericOwner(state.project, state.folder, itemId, ownerSection)
      : undefined;
  const targetSection = genericOwner ? genericOwner.section : section;
  const targetItemId = genericOwner ? genericOwner.itemId : itemId;
  const isBuiltin = builtin ?? isBuiltinItemInProject(state.project, targetSection, targetItemId);
  if (isBuiltin) return 'Built-in';
  if (!isFolderBound(state)) return 'Not saved yet';
  const resolved = resolveFolderItemFile(state.folder, targetSection, targetItemId);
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
