import { isProjectFolderEntry, PROJECT_FOLDER_ENTRY, type FolderProblem } from '../domain/project/folder';
import { Button } from '../ui/button';
import { useEscapeLayer } from '../ui/escape-layer';

export interface FolderProblemsDialogProps {
  folderName: string;
  problems: readonly FolderProblem[];
  opened?: boolean;
  onClose(): void;
}

/** Modal dialog listing load problems (`file` + `message`), either after opening valid items or when the entry manifest rejected the load. */
export function FolderProblemsDialog({
  folderName,
  problems,
  opened = true,
  onClose,
}: FolderProblemsDialogProps) {
  useEscapeLayer('dialog', true, () => {
    onClose();
  });

  const manifestFile = problems.find((p) => isProjectFolderEntry(p.file))?.file ?? PROJECT_FOLDER_ENTRY;
  const summary = opened
    ? `"${folderName}" opened with ${problems.length} problem${problems.length === 1 ? '' : 's'}. Valid items were loaded; problematic entries were skipped.`
    : `"${folderName}" could not be loaded because ${manifestFile} is invalid. The current project was kept unchanged.`;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="folder-problems-title">
        <header className="modal-head">
          <h2 id="folder-problems-title">Project load problems</h2>
          <Button className="btn-icon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            ✕
          </Button>
        </header>
        <div className="modal-body">
          <p className="muted" style={{ margin: 0 }}>
            {summary}
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>File</th>
                <th>Problem</th>
              </tr>
            </thead>
            <tbody>
              {problems.map((p, idx) => (
                <tr key={`${idx}:${p.file}:${p.message}`}>
                  <td>
                    <code>{p.file}</code>
                  </td>
                  <td className="error">{p.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <footer className="modal-foot">
          <Button variant="primary" onClick={onClose}>
            OK
          </Button>
        </footer>
      </div>
    </div>
  );
}

export interface SaveConflictDialogProps {
  folderName: string;
  files: readonly string[];
  unreadableFiles?: readonly string[];
  onReload(): void;
  onOverwrite(): void;
  onCancel(): void;
}

/** Modal dialog shown before Save when target files changed on disk outside DC Lab or could not be read when the folder opened. */
export function SaveConflictDialog({
  folderName,
  files,
  unreadableFiles = [],
  onReload,
  onOverwrite,
  onCancel,
}: SaveConflictDialogProps) {
  useEscapeLayer('dialog', true, () => {
    onCancel();
  });

  const hasChanged = files.length > 0;
  const hasUnreadable = unreadableFiles.length > 0;
  const heading =
    hasChanged && hasUnreadable
      ? 'Files changed or unreadable on disk'
      : hasUnreadable
        ? 'Unreadable files on disk'
        : 'Files changed on disk';
  const note =
    hasChanged && hasUnreadable
      ? 'Reload re-opens the folder from disk. Overwrite applies your current project to disk, replacing or removing these files and discarding any unread content on disk.'
      : hasUnreadable
        ? `Reload re-opens the folder from disk. Overwrite replaces ${unreadableFiles.length === 1 ? 'this file' : 'these files'} with your current project, discarding any unread content on disk.`
        : `Reload re-opens the folder from disk. Overwrite applies your current project to disk, replacing or removing ${files.length === 1 ? 'this file' : 'these files'}.`;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="save-conflict-title">
        <header className="modal-head">
          <h2 id="save-conflict-title">{heading}</h2>
          <Button className="btn-icon" aria-label="Close" title="Close (Esc)" onClick={onCancel}>
            ✕
          </Button>
        </header>
        <div className="modal-body">
          {hasChanged && (
            <>
              <p style={{ margin: 0 }}>
                {`${files.length === 1 ? '1 file' : `${files.length} files`} about to be saved or removed in "${folderName}" changed outside DC Lab since this folder was loaded:`}
              </p>
              <ul className="warnings">
                {files.map((path) => (
                  <li key={path}>
                    <code>{path}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          {hasUnreadable && (
            <>
              <p style={{ margin: 0 }}>
                {`${unreadableFiles.length === 1 ? '1 file' : `${unreadableFiles.length} files`} about to be saved in "${folderName}" could not be read when this folder was opened:`}
              </p>
              <ul className="warnings">
                {unreadableFiles.map((path) => (
                  <li key={path}>
                    <code>{path}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted" style={{ margin: 0 }}>
            {note}
          </p>
        </div>
        <footer className="modal-foot">
          <Button onClick={onCancel}>Cancel</Button>
          <Button onClick={onReload}>Reload</Button>
          <Button variant="danger" onClick={onOverwrite}>
            Overwrite
          </Button>
        </footer>
      </div>
    </div>
  );
}
