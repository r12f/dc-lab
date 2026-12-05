import { useEffect } from 'react';
import { PROJECT_FOLDER_ENTRY, type FolderProblem } from '../domain/project/folder';
import { Button } from '../ui/button';

export interface FolderProblemsDialogProps {
  folderName: string;
  problems: readonly FolderProblem[];
  opened?: boolean;
  onClose(): void;
}

/** Modal dialog listing load problems (`file` + `message`), either after opening valid items or when `main.dclab.json` rejected the load. */
export function FolderProblemsDialog({
  folderName,
  problems,
  opened = true,
  onClose,
}: FolderProblemsDialogProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const summary = opened
    ? `"${folderName}" opened with ${problems.length} problem${problems.length === 1 ? '' : 's'}. Valid items were loaded; problematic entries were skipped.`
    : `"${folderName}" could not be loaded because ${PROJECT_FOLDER_ENTRY} is invalid. The current project was kept unchanged.`;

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
  onReload(): void;
  onOverwrite(): void;
  onCancel(): void;
}

/** Modal dialog shown before Save when target files changed on disk outside DC Lab. */
export function SaveConflictDialog({
  folderName,
  files,
  onReload,
  onOverwrite,
  onCancel,
}: SaveConflictDialogProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="save-conflict-title">
        <header className="modal-head">
          <h2 id="save-conflict-title">Files changed on disk</h2>
          <Button className="btn-icon" aria-label="Close" title="Close (Esc)" onClick={onCancel}>
            ✕
          </Button>
        </header>
        <div className="modal-body">
          <p style={{ margin: 0 }}>
            {`${files.length === 1 ? '1 file' : `${files.length} files`} about to be saved in "${folderName}" changed outside DC Lab since this folder was loaded:`}
          </p>
          <ul className="warnings">
            {files.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          <p className="muted" style={{ margin: 0 }}>
            Reload re-opens the folder from disk. Overwrite replaces {files.length === 1 ? 'this file' : 'these files'} on disk with your current project.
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
