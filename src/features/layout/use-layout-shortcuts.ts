import { useEffect } from 'react';
import type { LayoutEditor } from './use-layout-editor';
import { isElementSelection, type LayoutSelection } from './selection';
import { duplicateRacks } from './layout-toolbar';

const LIST = { row: 'rows', aisle: 'aisles', tray: 'trays', facility: 'facilities', door: 'doors' } as const;

export interface DcColoShortcutTarget {
  ids: readonly string[];
  onSelect(ids: string[]): void;
}

/** Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo & redo, Ctrl+D duplicates and Delete removes the selected colos/racks/rows/aisles/trays/facilities (not while typing or viewing a trace). */
export function useLayoutShortcuts(
  editor: LayoutEditor,
  sel: LayoutSelection | undefined,
  setSel: (s: LayoutSelection | undefined) => void,
  active: boolean,
  dcColoSelection?: DcColoShortcutTarget,
  disabled = false,
) {
  useEffect(() => {
    if (disabled) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'SELECT' ||
          t.tagName === 'TEXTAREA' ||
          t.closest?.('input') ||
          t.closest?.('select') ||
          t.closest?.('textarea'))
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) editor.redo();
        else editor.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        editor.redo();
        return;
      }
      if (!active) return;
      if (dcColoSelection) {
        if (!dcColoSelection.ids.length) return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
          e.preventDefault();
          const ids = editor.duplicateColos(dcColoSelection.ids);
          if (ids.length) dcColoSelection.onSelect(ids);
        } else if (e.key === 'Delete') {
          editor.removeColos(dcColoSelection.ids);
          dcColoSelection.onSelect([]);
        }
        return;
      }
      if (sel?.kind === 'assignment') {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
          e.preventDefault();
          duplicateRacks(editor, sel.ids, setSel);
        } else if (e.key === 'Delete') {
          editor.unassignAll(sel.ids);
          setSel(undefined);
        }
        return;
      }
      if (!isElementSelection(sel)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setSel({ kind: sel.kind, ids: editor.duplicate(sel.kind, sel.ids) });
      } else if (e.key === 'Delete') {
        editor.removeElements(LIST[sel.kind], sel.ids);
        setSel(undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, sel, setSel, active, dcColoSelection, disabled]);
}
