import { useEffect } from 'react';
import { useAppStore } from '../state/store';
import { emptyProject, type Project } from '../domain/project/types';
import { parseOpenedFile, serializeProject, type ParsedOpenedFile } from '../domain/project/serializer';
import { slugify } from '../domain/ids';
import { projectFiles } from '../io/gateway';
import { isAbort } from '../io/file-gateway';
import { forgetFile, readRecent, rememberFile } from '../io/recent-files';

/** Handle behind a file ref (File System Access API only). */
const handleOf = (ref: unknown): FileSystemFileHandle | undefined => (ref as { handle?: FileSystemFileHandle } | undefined)?.handle;
const remember = (ref: unknown) => { const h = handleOf(ref); if (h) void rememberFile(h).catch(() => undefined); };

function report(e: unknown, action: string) {
  if (!isAbort(e)) alert(`${action} failed: ${(e as Error).message}`);
}

/** Project file commands: New, Open (+ recent), Save, Save As. */
export function useProjectFile() {
  const project = useAppStore((s) => s.project);
  const file = useAppStore((s) => s.file);
  const dirty = useAppStore((s) => s.project !== s.savedProject);
  const setProject = useAppStore((s) => s.setProject);
  const bindFile = useAppStore((s) => s.bindFile);

  // Nothing is kept in the browser: a page reload drops the project, so warn while there are unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const confirmDiscard = () => !dirty || confirm('Discard unsaved changes to the current project?');

  const newProject = () => {
    if (!confirmDiscard()) return;
    const p = emptyProject();
    setProject(p);
    bindFile(undefined, p);
  };

  const applyOpened = (parsed: ParsedOpenedFile) => {
    setProject(parsed.project);
    if (parsed.openedEntity) {
      const { tab, selectionId } = parsed.openedEntity;
      useAppStore.getState().setTab(tab);
      useAppStore.getState().select(tab, selectionId);
    }
  };

  // Open replaces the current project with the file (a clean start, no prompt).
  // Only `dc-lab/project@1` files bind a write-back handle; single-item JSON files start unsaved so Save prompts Save As.
  const open = async () => {
    try {
      const opened = await projectFiles.open();
      if (!opened) return;
      const parsed = parseOpenedFile(opened.text);
      applyOpened(parsed);
      const loaded = useAppStore.getState().project;
      if (parsed.kind === 'project') {
        bindFile(projectFiles.canWriteBack ? opened.ref : undefined, loaded);
        remember(opened.ref);
      } else {
        bindFile(undefined, loaded);
      }
    } catch (e) {
      report(e, 'Open');
    }
  };

  /** Re-reads the open file from disk (after editing it outside the app): replaces the project, no prompt. */
  const reload = async () => {
    const h = handleOf(file);
    if (!h) return;
    await openRecent(h);
  };

  /** Opens a previously used local file (from the recent list); Save writes back only to project files. */
  const openRecent = async (handle: FileSystemFileHandle) => {
    try {
      const parsed = parseOpenedFile(await readRecent(handle));
      applyOpened(parsed);
      const loaded = useAppStore.getState().project;
      if (parsed.kind === 'project') {
        bindFile({ name: handle.name, handle } as never, loaded);
        void rememberFile(handle).catch(() => undefined);
      } else {
        bindFile(undefined, loaded);
        void forgetFile(handle).catch(() => undefined);
      }
    } catch (e) {
      if (isAbort(e)) return;
      if ((e as DOMException).name === 'NotFoundError') {
        alert(`${handle.name} no longer exists; removed from the recent list.`);
        void forgetFile(handle).catch(() => undefined);
      } else report(e, 'Open');
    }
  };

  const saveAs = async (p: Project = project) => {
    try {
      const ref = await projectFiles.saveAs(`${slugify(p.name)}.dclab.json`, serializeProject(p));
      if (ref) { bindFile(projectFiles.canWriteBack ? ref : undefined, p); remember(ref); }
    } catch (e) {
      report(e, 'Save As');
    }
  };

  const save = async () => {
    if (!file) return saveAs();
    try {
      await projectFiles.save(file, serializeProject(project));
      bindFile(file, project);
    } catch (e) {
      report(e, 'Save');
    }
  };

  return { file, dirty, newProject, open, openRecent, reload, canReload: !!handleOf(file), save, saveAs: () => saveAs() };
}
