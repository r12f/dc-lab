import { useEffect, useRef, useState } from 'react';
import {
  clearRecent,
  listRecent,
  supportsRecentFiles,
  type RecentFile,
  type RecentHandle,
} from '../io/recent-files';
import { Button } from '../ui/button';
import { isInsideHiddenAncestor, useEscapeLayer } from '../ui/escape-layer';

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

export interface RecentFilesMenuProps {
  onOpenFolder(): void;
  onOpenFile(): void;
  onOpenRecent(handle: RecentHandle): void;
}

/** `Open ▾` dropdown: Open folder…, Open file… (`project@1` / standalone item JSON), and recent folders & files. */
export function RecentFilesMenu({ onOpenFolder, onOpenFile, onOpenRecent }: RecentFilesMenuProps) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<RecentFile[]>([]);
  const ref = useRef<HTMLSpanElement>(null);
  const supported = supportsRecentFiles();

  useEscapeLayer('menu', open, () => {
    if (isInsideHiddenAncestor(ref.current)) return false;
    setOpen(false);
    return true;
  });

  useEffect(() => {
    if (!open) return;
    if (supported) void listRecent().then(setItems);
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => {
      window.removeEventListener('mousedown', close);
    };
  }, [open, supported]);

  return (
    <span ref={ref} className="dropdown">
      <Button
        className="btn-caret"
        aria-label="Open menu"
        aria-expanded={open}
        title="Open folder, single JSON file, or recent project"
        onClick={() => setOpen(!open)}
      >
        ▾
      </Button>
      {open && (
        <div className="dropdown-menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="dropdown-item"
            onClick={() => {
              setOpen(false);
              onOpenFolder();
            }}
          >
            <span>Open folder…</span>
            <small>Ctrl+O</small>
          </button>
          <button
            type="button"
            role="menuitem"
            className="dropdown-item"
            onClick={() => {
              setOpen(false);
              onOpenFile();
            }}
          >
            <span>Open file…</span>
            <small>.json</small>
          </button>
          <div className="dropdown-title">Recent</div>
          {!supported && <div className="dropdown-empty">Recent projects need Chrome or Edge.</div>}
          {supported && items.length === 0 && (
            <div className="dropdown-empty">No recent projects yet — Open or Save As a project folder.</div>
          )}
          {supported &&
            items.map((f) => {
              const isDir = f.handle.kind === 'directory';
              return (
                <button
                  key={`${isDir ? 'dir' : 'file'}:${f.name}-${f.usedAt}`}
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => {
                    setOpen(false);
                    onOpenRecent(f.handle);
                  }}
                >
                  <span>{isDir ? `${f.name}/` : f.name}</span>
                  <small>{when(f.usedAt)}</small>
                </button>
              );
            })}
          {supported && items.length > 0 && (
            <button
              type="button"
              className="dropdown-item muted"
              onClick={() => {
                void clearRecent().then(() => setItems([]));
              }}
            >
              Clear list
            </button>
          )}
        </div>
      )}
    </span>
  );
}
