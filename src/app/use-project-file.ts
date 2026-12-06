import { useEffect, useState } from 'react';
import {
  applyFolderWrites,
  FOLDER_SECTIONS,
  hasManifestProblem,
  isProjectFolderEntry,
  loadProjectFolder,
  newProjectFolder,
  planFolderOverwrite,
  planFolderSave,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_ENTRY_YAML,
  PROJECT_FOLDER_SCHEMA,
  projectToFolder,
  SECTION_TO_LIST_KEY,
  type FolderProblem,
  type FolderSection,
  type FolderUnreadableFile,
  type FolderWrite,
  type ProjectDirectory,
  type ProjectFolder,
} from '../domain/project/folder';
import { parseYamlData } from '../domain/yaml';
import { parseOpenedFile, type ParsedOpenedFile } from '../domain/project/serializer';
import type { Project } from '../domain/project/types';
import { isAbort, isNotFoundError, type FileRef, type FolderRef } from '../io/file-gateway';
import { projectFiles } from '../io/gateway';
import {
  forgetHandle,
  openRecentDirectory,
  readRecent,
  rememberHandle,
  type RecentHandle,
} from '../io/recent-files';
import { useAppStore } from '../state/store';

export type ProjectFolderDialogState =
  | {
      readonly kind: 'problems';
      readonly folderName: string;
      readonly opened: boolean;
      readonly problems: readonly FolderProblem[];
    }
  | {
      readonly kind: 'conflict';
      readonly folderRef: FolderRef;
      readonly project: Project;
      readonly folder: ProjectFolder;
      readonly writes: readonly FolderWrite[];
      readonly deletes: readonly string[];
      readonly changedFiles: readonly string[];
      readonly unreadableFiles: readonly string[];
    };

const fileHandleOf = (ref: FileRef | undefined): FileSystemFileHandle | undefined => {
  const h = (ref as { handle?: FileSystemHandle } | undefined)?.handle;
  return h && h.kind !== 'directory' ? (h as FileSystemFileHandle) : undefined;
};

const folderRefOf = (ref: FileRef | undefined): FolderRef | undefined =>
  ref && (ref as Partial<FolderRef>).kind === 'directory' ? (ref as FolderRef) : undefined;

function report(e: unknown, action: string): void {
  if (!isAbort(e)) alert(`${action} failed: ${(e as Error).message}`);
}

/** Strips loaded disk texts and baselines so `planFolderSave` emits every file of the current folder layout. */
function stripFolderDiskBaseline(folder: ProjectFolder, project: Project): ProjectFolder {
  const activePathsBySection = new Map<FolderSection, Set<string>>();
  for (const section of FOLDER_SECTIONS) {
    const list = project[SECTION_TO_LIST_KEY[section]] as readonly { id: string }[];
    const paths = new Set<string>();
    const secMap = folder.itemFiles[section];
    for (const item of list) {
      if (Object.hasOwn(secMap, item.id)) paths.add(secMap[item.id]);
    }
    activePathsBySection.set(section, paths);
  }
  return {
    entryPath: folder.entryPath,
    manifest: folder.manifest,
    files: folder.files
      .filter((f) => activePathsBySection.get(f.section)?.has(f.path))
      .map((f) => ({ ...f, text: '', lastModified: 0 })),
    itemFiles: folder.itemFiles,
  };
}

function parseSingleOpenedFile(fileName: string, text: string): ParsedOpenedFile {
  const lower = fileName.toLowerCase();
  let raw: unknown;
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    raw = parseYamlData(text);
  } else {
    raw = JSON.parse(text);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { schema?: unknown }).schema === PROJECT_FOLDER_SCHEMA) {
    throw new Error(`${fileName} is a project folder entry file — use Open to open its folder.`);
  }
  return parseOpenedFile(text);
}

/** Project folder & legacy-file commands: New, Open (folder), Open file…, Open recent, Reload, Save, Save As. */
export function useProjectFile() {
  const file = useAppStore((s) => s.file);
  const dirty = useAppStore((s) => s.project !== s.savedProject);
  const setProject = useAppStore((s) => s.setProject);
  const bindFile = useAppStore((s) => s.bindFile);
  const [dialog, setDialog] = useState<ProjectFolderDialogState>();

  const canSave = projectFiles.canWriteBack;
  const boundFolder = folderRefOf(file);
  const canReload = Boolean(boundFolder && projectFiles.directoryOf(boundFolder));

  // Nothing is kept in the browser: a page reload drops the project, so warn while there are unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const confirmDiscard = () => {
    const { project, savedProject } = useAppStore.getState();
    return project === savedProject || confirm('Discard unsaved changes to the current project?');
  };

  const newProject = () => {
    if (!confirmDiscard()) return;
    const { project: fresh, folder: freshFolder } = newProjectFolder();
    setProject(fresh);
    bindFile(undefined, useAppStore.getState().project, freshFolder, undefined);
    setDialog(undefined);
  };

  const applyOpened = (parsed: ParsedOpenedFile) => {
    setProject(parsed.project);
    if (parsed.openedEntity) {
      const { tab, selectionId } = parsed.openedEntity;
      useAppStore.getState().setTab(tab);
      useAppStore.getState().select(tab, selectionId);
    }
  };

  const loadFromDirectory = async (
    ref: FolderRef,
    dir: ProjectDirectory,
    rememberInRecent: boolean,
    promptDiscard = true,
  ): Promise<void> => {
    let listedManifest = false;
    let manifestMtime: number | undefined;
    const trackedDir: ProjectDirectory = {
      async list() {
        const paths = await dir.list();
        listedManifest = paths.some(isProjectFolderEntry);
        return paths;
      },
      async read(path: string) {
        const res = await dir.read(path);
        if (isProjectFolderEntry(path)) manifestMtime = res.lastModified;
        return res;
      },
    };
    const result = await loadProjectFolder(trackedDir);
    const missingManifest = result.problems.find((p) => p.kind === 'missing-manifest');
    if (missingManifest) {
      throw new Error(
        listedManifest
          ? missingManifest.message
          : `No ${PROJECT_FOLDER_ENTRY_JSON} or ${PROJECT_FOLDER_ENTRY_YAML} found in "${ref.name}".`,
      );
    }
    if (hasManifestProblem(result.problems)) {
      setDialog({
        kind: 'problems',
        folderName: ref.name,
        opened: false,
        problems: result.problems,
      });
      return;
    }
    if (promptDiscard && !confirmDiscard()) return;
    setProject(result.project);
    const loaded = useAppStore.getState().project;
    bindFile(ref, loaded, result.folder, manifestMtime);
    if (rememberInRecent && ref.handle) {
      void rememberHandle(ref.handle).catch(() => undefined);
    }
    if (result.problems.length > 0) {
      setDialog({
        kind: 'problems',
        folderName: ref.name,
        opened: true,
        problems: result.problems,
      });
    } else {
      setDialog(undefined);
    }
  };

  /** Opens a project folder (`main.dclab.yaml` or `main.dclab.json` + globbed data files). */
  const open = async () => {
    try {
      const opened = await projectFiles.openFolder();
      if (!opened) return;
      await loadFromDirectory(opened.ref, opened.dir, true);
    } catch (e) {
      report(e, 'Open');
    }
  };

  const syncSingleFileProblems = (fileName: string, problems?: readonly string[]) => {
    if (problems && problems.length > 0) {
      setDialog({
        kind: 'problems',
        folderName: fileName,
        opened: true,
        problems: problems.map((message) => ({
          kind: 'unknown-device',
          file: fileName,
          message,
        })),
      });
    } else {
      setDialog(undefined);
    }
  };

  const commitOpenedFile = (fileName: string, parsed: ParsedOpenedFile): boolean => {
    if (!confirmDiscard()) return false;
    applyOpened(parsed);
    const loaded = useAppStore.getState().project;
    bindFile(undefined, loaded, undefined, undefined);
    syncSingleFileProblems(fileName, parsed.problems);
    return true;
  };

  /** Opens a legacy `dc-lab/project@1` file or standalone item JSON (`Open ▾` -> `Open file…`); has no bound folder. */
  const openFile = async () => {
    try {
      const opened = await projectFiles.openFile();
      if (!opened) return;
      const parsed = parseSingleOpenedFile(opened.ref.name, opened.text);
      if (!commitOpenedFile(opened.ref.name, parsed)) return;
      if (parsed.kind === 'project') {
        const fh = fileHandleOf(opened.ref);
        if (fh) void rememberHandle(fh).catch(() => undefined);
      }
    } catch (e) {
      report(e, 'Open');
    }
  };

  /** Re-reads the bound project folder from disk (re-evaluating all globs so files added outside the app appear). */
  const reload = async () => {
    const curFolderRef = folderRefOf(useAppStore.getState().file);
    if (!curFolderRef) return;
    const dir = projectFiles.directoryOf(curFolderRef);
    if (!dir) return;
    try {
      await loadFromDirectory(curFolderRef, dir, false);
    } catch (e) {
      report(e, 'Reload');
    }
  };

  /** Opens a remembered folder or file handle from IndexedDB. */
  const openRecent = async (handle: RecentHandle) => {
    try {
      if (handle.kind === 'directory') {
        const dir = await openRecentDirectory(handle);
        await loadFromDirectory({ kind: 'directory', name: handle.name, handle }, dir, true);
        return;
      }
      const fh = handle as FileSystemFileHandle;
      const parsed = parseSingleOpenedFile(fh.name, await readRecent(fh));
      if (!commitOpenedFile(fh.name, parsed)) return;
      if (parsed.kind === 'project') {
        void rememberHandle(fh).catch(() => undefined);
      } else {
        void forgetHandle(fh).catch(() => undefined);
      }
    } catch (e) {
      if (isAbort(e)) return;
      if (isNotFoundError(e)) {
        alert(`${handle.name} no longer exists; removed from the recent list.`);
        void forgetHandle(handle).catch(() => undefined);
      } else {
        report(e, 'Open');
      }
    }
  };

  const flushSaveWrites = async (
    targetRef: FolderRef,
    targetProject: Project,
    baseFolder: ProjectFolder,
    writes: readonly FolderWrite[],
    prevManifestMtime: number | undefined,
    removePaths?: readonly string[],
  ): Promise<void> => {
    const lastModifiedByPath = await projectFiles.writeFolder(
      targetRef,
      writes,
      removePaths && removePaths.length > 0 ? { removePaths } : undefined,
    );
    const savedFolder = applyFolderWrites(baseFolder, targetProject, writes, lastModifiedByPath);
    const entryPath = savedFolder.entryPath;
    const nextManifestMtime = Object.hasOwn(lastModifiedByPath, entryPath)
      ? lastModifiedByPath[entryPath]
      : prevManifestMtime;
    bindFile(targetRef, targetProject, savedFolder, nextManifestMtime);
    if (targetRef.handle) {
      void rememberHandle(targetRef.handle).catch(() => undefined);
    }
  };

  const saveAs = async (p: Project = useAppStore.getState().project) => {
    if (!projectFiles.canWriteBack) return;
    try {
      const picked = await projectFiles.pickSaveFolder();
      if (!picked) return;

      const curFolder = useAppStore.getState().folder;
      const hasManifestSections =
        curFolder !== undefined && FOLDER_SECTIONS.some((s) => curFolder.manifest[s].length > 0);
      const { baseFolder, writes, nextManifest } = hasManifestSections
        ? (() => {
            const freshBase = stripFolderDiskBaseline(curFolder, p);
            const { writes: plannedWrites } = planFolderSave(freshBase, p);
            const previewFolder = applyFolderWrites(freshBase, p, plannedWrites);
            return {
              baseFolder: freshBase,
              writes: plannedWrites,
              nextManifest: previewFolder.manifest,
            };
          })()
        : (() => {
            const { folder: converted, writes: convertedWrites } = projectToFolder(p);
            return {
              baseFolder: converted,
              writes: convertedWrites,
              nextManifest: converted.manifest,
            };
          })();

      const existingJsonMtime = await projectFiles.lastModified(picked, PROJECT_FOLDER_ENTRY_JSON);
      const existingYamlMtime = await projectFiles.lastModified(picked, PROJECT_FOLDER_ENTRY_YAML);
      const existingEntryPath =
        existingJsonMtime !== undefined
          ? PROJECT_FOLDER_ENTRY_JSON
          : existingYamlMtime !== undefined
            ? PROJECT_FOLDER_ENTRY_YAML
            : undefined;
      if (
        existingEntryPath !== undefined &&
        !confirm(`"${picked.name}" already contains ${existingEntryPath}. Overwrite existing project files?`)
      ) {
        return;
      }

      const targetDir = projectFiles.directoryOf(picked);
      const overwrite = targetDir
        ? await planFolderOverwrite(targetDir, nextManifest, writes)
        : { matchedPaths: [], removePaths: [] };
      if (
        existingEntryPath === undefined &&
        overwrite.matchedPaths.length > 0 &&
        !confirm(`"${picked.name}" already contains project data files. Overwrite existing project files?`)
      ) {
        return;
      }

      await flushSaveWrites(picked, p, baseFolder, writes, undefined, overwrite.removePaths);
      setDialog(undefined);
    } catch (e) {
      report(e, 'Save As');
    }
  };

  const save = async () => {
    if (!projectFiles.canWriteBack) return;
    const {
      file: curFile,
      folder: curFolder,
      project: curProject,
      manifestLastModified: curManifestMtime,
    } = useAppStore.getState();
    const curFolderRef = folderRefOf(curFile);
    if (!curFolderRef || !curFolder || !projectFiles.directoryOf(curFolderRef)) {
      return saveAs(curProject);
    }
    try {
      const { writes, deletes } = planFolderSave(curFolder, curProject);
      if (writes.length === 0 && deletes.length === 0) {
        bindFile(curFolderRef, curProject, curFolder, curManifestMtime);
        return;
      }
      const loadedMtimeByPath = new Map<string, number>();
      for (const f of curFolder.files) loadedMtimeByPath.set(f.path, f.lastModified);
      const unreadableByPath = new Map<string, FolderUnreadableFile>();
      for (const u of curFolder.unreadableFiles ?? []) unreadableByPath.set(u.path, u);

      const changedFiles: string[] = [];
      const unreadableFiles: string[] = [];
      for (const w of writes) {
        const diskMtime = await projectFiles.lastModified(curFolderRef, w.path);
        const unreadable = unreadableByPath.get(w.path);
        if (unreadable !== undefined) {
          if (diskMtime === undefined) continue;
          if (unreadable.lastModified !== undefined && diskMtime !== unreadable.lastModified) {
            changedFiles.push(w.path);
          } else {
            unreadableFiles.push(w.path);
          }
          continue;
        }
        const expectedMtime =
          w.path === curFolder.entryPath ? curManifestMtime : loadedMtimeByPath.get(w.path);
        if (diskMtime !== expectedMtime) {
          changedFiles.push(w.path);
        }
      }
      for (const delPath of deletes) {
        const expectedMtime = loadedMtimeByPath.get(delPath);
        const diskMtime = await projectFiles.lastModified(curFolderRef, delPath);
        if (diskMtime !== undefined && diskMtime !== expectedMtime) {
          changedFiles.push(delPath);
        }
      }
      if (changedFiles.length > 0 || unreadableFiles.length > 0) {
        setDialog({
          kind: 'conflict',
          folderRef: curFolderRef,
          project: curProject,
          folder: curFolder,
          writes,
          deletes,
          changedFiles,
          unreadableFiles,
        });
        return;
      }
      await flushSaveWrites(curFolderRef, curProject, curFolder, writes, curManifestMtime, deletes);
    } catch (e) {
      report(e, 'Save');
    }
  };

  const closeProblemsDialog = () => {
    if (dialog?.kind === 'problems') setDialog(undefined);
  };

  const cancelConflict = () => {
    if (dialog?.kind === 'conflict') setDialog(undefined);
  };

  const overwriteConflict = async () => {
    if (dialog?.kind !== 'conflict') return;
    const pending = dialog;
    setDialog(undefined);
    try {
      await flushSaveWrites(
        pending.folderRef,
        pending.project,
        pending.folder,
        pending.writes,
        useAppStore.getState().manifestLastModified,
        pending.deletes,
      );
    } catch (e) {
      report(e, 'Save');
    }
  };

  const reloadConflict = async () => {
    if (dialog?.kind !== 'conflict') return;
    const { folderRef } = dialog;
    setDialog(undefined);
    const dir = projectFiles.directoryOf(folderRef);
    if (!dir) return;
    try {
      await loadFromDirectory(folderRef, dir, false, false);
    } catch (e) {
      report(e, 'Reload');
    }
  };

  return {
    file,
    dirty,
    canSave,
    canReload,
    dialog,
    dialogOpen: dialog !== undefined,
    newProject,
    open,
    openFile,
    openRecent,
    reload,
    save,
    saveAs: () => saveAs(),
    closeProblemsDialog,
    cancelConflict,
    overwriteConflict,
    reloadConflict,
  };
}
