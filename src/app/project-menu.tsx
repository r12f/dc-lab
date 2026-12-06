import { useEffect } from 'react';
import { SAVE_FOLDER_UNSUPPORTED_TOOLTIP } from '../io/fallback-gateway';
import { useAppStore } from '../state/store';
import { Button } from '../ui/button';
import { FolderProblemsDialog, SaveConflictDialog } from './project-folder-dialogs';
import { RecentFilesMenu } from './recent-files-menu';
import { useProjectFile } from './use-project-file';

export type ProjectFileState = ReturnType<typeof useProjectFile>;

export function ProjectMenuControls({ pf }: { pf: ProjectFileState }) {
  const name = useAppStore((s) => s.project.name);
  const renameProject = useAppStore((s) => s.renameProject);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        if (!pf.dialogOpen && pf.canSave) void (e.shiftKey ? pf.saveAs() : pf.save());
      } else if (k === 'r' && pf.canReload && !e.shiftKey) {
        // Reload the project folder instead of the page.
        e.preventDefault();
        if (!pf.dialogOpen) void pf.reload();
      } else if (k === 'o' && !e.shiftKey) {
        e.preventDefault();
        if (!pf.dialogOpen) void pf.open();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const fileTitle = pf.file
    ? `${pf.file.name}${pf.dirty ? ' (unsaved changes)' : ''}${pf.canSave ? ' — Save writes to this folder' : ` — ${SAVE_FOLDER_UNSUPPORTED_TOOLTIP}`}`
    : `Not saved to a folder yet${pf.dirty ? ' (unsaved changes)' : ''}`;

  return (
    <div className="project-menu">
      <input
        className="project-name"
        value={name}
        onChange={(e) => renameProject(e.target.value)}
        title="Project name"
      />
      <span className="file-status" title={fileTitle}>
        <span className="file-name">{pf.file?.name ?? 'unsaved'}</span>
        {pf.dirty && (
          <span className="file-dirty" aria-label="Unsaved changes">
            •
          </span>
        )}
      </span>
      <Button onClick={pf.newProject}>New</Button>
      <span className="split-btn">
        <Button onClick={() => void pf.open()} title="Open a project folder (Ctrl+O)">
          Open
        </Button>
        <RecentFilesMenu
          onOpenFolder={() => void pf.open()}
          onOpenFile={() => void pf.openFile()}
          onOpenRecent={(h) => void pf.openRecent(h)}
        />
      </span>
      <Button
        className="btn-icon"
        disabled={!pf.canReload}
        onClick={() => void pf.reload()}
        aria-label="Reload"
        title={pf.canReload ? `Reload ${pf.file?.name} from disk (Ctrl+R)` : 'Open a project folder first'}
      >
        ⟳
      </Button>
      <Button
        variant="primary"
        disabled={!pf.canSave}
        onClick={() => void pf.save()}
        title={pf.canSave ? 'Save (Ctrl+S)' : SAVE_FOLDER_UNSUPPORTED_TOOLTIP}
      >
        Save
      </Button>
      <Button
        disabled={!pf.canSave}
        onClick={() => void pf.saveAs()}
        title={pf.canSave ? 'Save As (Ctrl+Shift+S)' : SAVE_FOLDER_UNSUPPORTED_TOOLTIP}
      >
        Save As
      </Button>
    </div>
  );
}

export function ProjectMenuDialogs({ pf }: { pf: ProjectFileState }) {
  return (
    <>
      {pf.dialog?.kind === 'problems' && (
        <FolderProblemsDialog
          folderName={pf.dialog.folderName}
          opened={pf.dialog.opened}
          problems={pf.dialog.problems}
          onClose={pf.closeProblemsDialog}
        />
      )}
      {pf.dialog?.kind === 'conflict' && (
        <SaveConflictDialog
          folderName={pf.dialog.folderRef.name}
          files={pf.dialog.changedFiles}
          unreadableFiles={pf.dialog.unreadableFiles}
          onReload={() => void pf.reloadConflict()}
          onOverwrite={() => void pf.overwriteConflict()}
          onCancel={pf.cancelConflict}
        />
      )}
    </>
  );
}

/** Project name, bound folder status, and New / Open ▾ / Reload / Save / Save As. */
export function ProjectMenu() {
  const pf = useProjectFile();
  return (
    <>
      <ProjectMenuControls pf={pf} />
      <ProjectMenuDialogs pf={pf} />
    </>
  );
}
