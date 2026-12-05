import type { StateCreator } from 'zustand';
import { newProjectFolder, type ProjectFolder } from '../domain/project/folder';
import type { FileRef } from '../io/file-gateway';

/** The folder (or read-only snapshot) the project is bound to (not persisted: handles do not survive reloads). */
export interface FileSlice {
  file?: FileRef;
  /** Folder manifest, matched files, and item -> file index (`undefined` after opening a legacy `project@1` or item JSON). */
  folder?: ProjectFolder;
  /** On-disk `lastModified` of `main.dclab.json` when the folder was loaded or last saved. */
  manifestLastModified?: number;
  /** Project object last written to / read from `file`; differs from `project` when dirty. */
  savedProject?: unknown;
  bindFile(
    file: FileRef | undefined,
    savedProject: unknown,
    folder?: ProjectFolder,
    manifestLastModified?: number,
  ): void;
}

export const createFileSlice: StateCreator<FileSlice, [], [], FileSlice> = (set) => ({
  file: undefined,
  folder: newProjectFolder().folder,
  manifestLastModified: undefined,
  savedProject: undefined,
  bindFile: (file, savedProject, folder, manifestLastModified) =>
    set({ file, savedProject, folder, manifestLastModified }),
});
