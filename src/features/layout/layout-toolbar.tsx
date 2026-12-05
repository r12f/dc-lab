import { useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/button';
import { isInsideHiddenAncestor, useEscapeLayer } from '../../ui/escape-layer';
import { useAppStore } from '../../state/store';
import type { LayoutEditor } from './use-layout-editor';
import { isElementSelection, type ElementKind, type LayoutSelection } from './selection';
import type { DcLayout } from '../../domain/layout/types';
import { canAddFloatingTray, canAddTray, insertAnchor } from '../../domain/layout/insert';

interface Props {
  layout: DcLayout;
  coloId?: string;
  editor: LayoutEditor;
  dcOverview?: boolean;
  selectedColoIds?: readonly string[];
  onSelectColos?(ids: string[]): void;
  selection?: LayoutSelection;
  onSelect(sel: LayoutSelection | undefined): void;
}

interface AddMenuItem {
  label: string;
  hint: string;
  disabled?: boolean;
  run(): void;
}

function UndoButton({ editor }: { editor: LayoutEditor }) {
  const canUndo = useAppStore((s) => s.past.length > 0);
  return (
    <Button disabled={!canUndo} title="Undo (Ctrl+Z)" onClick={() => editor.undo()}>
      Undo
    </Button>
  );
}

/** Canvas title-bar edit actions: DC overview (`+ Colo`, Duplicate, Delete, Undo) or floor plan (`+ Add ▾`, Duplicate, Delete, Undo). */
export function LayoutToolbar({
  layout,
  coloId,
  editor,
  dcOverview = false,
  selectedColoIds,
  onSelectColos,
  selection,
  onSelect,
}: Props) {
  if (dcOverview) {
    const coloCount = selectedColoIds?.length ?? 0;
    return (
      <div className="toolbar-group">
        <Button
          variant="primary"
          title="Add an empty colo east of the rightmost colo"
          onClick={() => {
            const id = editor.addColo();
            if (id) onSelectColos?.([id]);
          }}
        >
          + Colo
        </Button>
        <Button
          disabled={!coloCount}
          title="Ctrl+D"
          onClick={() => {
            if (!selectedColoIds?.length) return;
            const ids = editor.duplicateColos(selectedColoIds);
            if (ids.length) onSelectColos?.(ids);
          }}
        >
          {`Duplicate${coloCount > 1 ? ` (${coloCount})` : ''}`}
        </Button>
        <Button
          variant="danger"
          disabled={!coloCount}
          title="Delete"
          onClick={() => {
            if (!selectedColoIds?.length) return;
            editor.removeColos(selectedColoIds);
            onSelectColos?.([]);
          }}
        >
          Delete
        </Button>
        <UndoButton editor={editor} />
      </div>
    );
  }

  const elements = isElementSelection(selection) ? selection : undefined;
  const racks = selection?.kind === 'assignment' ? selection.ids : undefined;
  const n = elements?.ids.length ?? racks?.length ?? 0;
  // New elements go after the selection; the new element becomes the selection, so repeated adds chain.
  const anchor = insertAnchor(layout, selection, coloId);
  const added = (kind: ElementKind, id: string | undefined) => { if (id) onSelect({ kind, ids: [id] }); };
  const list = elements && ({ row: 'rows', aisle: 'aisles', tray: 'trays', facility: 'facilities', door: 'doors' } as const)[elements.kind];
  const hasAisle = canAddTray(layout, coloId);
  const hasBand = canAddFloatingTray(layout, coloId);
  const items: AddMenuItem[] = [
    { label: 'Row', hint: 'after the selected row / aisle, else at the east end', run: () => added('row', editor.addRow(anchor)) },
    { label: 'Aisle', hint: 'after the selected row / aisle, else at the east end', run: () => added('aisle', editor.addAisle(anchor)) },
    { label: 'Cross aisle', hint: 'across the rack area; what follows forms the next row block', run: () => added('aisle', editor.addCrossAisle(anchor)) },
    {
      label: 'Tray',
      hint: hasAisle ? 'along the selected aisle / cross aisle, else the next aisle' : 'add an aisle or cross aisle first',
      disabled: !hasAisle,
      run: () => added('tray', editor.addTray(anchor)),
    },
    {
      label: 'Floating tray',
      hint: hasBand ? 'across the selected rows, over the rack tops' : 'add a row or aisle first',
      disabled: !hasBand,
      run: () => added('tray', editor.addFloating(anchor)),
    },
    { label: 'PDU', hint: 'next to the selected facility', run: () => added('facility', editor.addFacility('pdu', anchor)) },
    { label: 'Cooling', hint: 'next to the selected facility', run: () => added('facility', editor.addFacility('cooling', anchor)) },
    { label: 'Door', hint: 'entry on the south wall, or next to the selected door', run: () => added('door', editor.addDoor(anchor)) },
  ];
  return (
    <div className="toolbar-group">
      <AddMenu items={items} />
      <Button disabled={!n} title="Ctrl+D"
        onClick={() => {
          if (elements) onSelect({ kind: elements.kind, ids: editor.duplicate(elements.kind, elements.ids) });
          else if (racks) duplicateRacks(editor, racks, onSelect);
        }}>
        {`Duplicate${n > 1 ? ` (${n})` : ''}`}
      </Button>
      <Button variant="danger" disabled={!n} title="Delete"
        onClick={() => {
          if (elements && list) editor.removeElements(list, elements.ids);
          else if (racks) editor.unassignAll(racks);
          onSelect(undefined);
        }}>Delete</Button>
      <UndoButton editor={editor} />
    </div>
  );
}

/** Copies the racks next to themselves and selects the copies; racks with no room are reported. */
export function duplicateRacks(editor: LayoutEditor, ids: string[], onSelect: (sel: LayoutSelection | undefined) => void) {
  const r = editor.duplicateRacks(ids);
  if (r.ids.length) onSelect({ kind: 'assignment', ids: r.ids });
  if (r.skipped.length) alert(`Not duplicated:\n${r.skipped.join('\n')}`);
}

/** View controls (right before the zoom buttons): rotate the plan 90°. */
export function LayoutViewControls({ editor }: { editor: LayoutEditor }) {
  return (
    <>
      <Button title="Rotate view 90° counter-clockwise" onClick={() => editor.rotateView(-90)}>⟲</Button>
      <Button title="Rotate view 90° clockwise (e.g. to show rows running east–west)" onClick={() => editor.rotateView(90)}>⟳ 90°</Button>
    </>
  );
}

/** "+ Add ▾": one menu of everything that can be added; closes on pick, outside click or Escape. */
function AddMenu({ items }: { items: AddMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement | null>(null);
  useEscapeLayer('menu', open, () => {
    if (isInsideHiddenAncestor(root.current)) return false;
    setOpen(false);
    return true;
  });
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', down);
    return () => window.removeEventListener('pointerdown', down);
  }, [open]);
  return (
    <span ref={root} className="dropdown">
      <Button variant="primary" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>+ Add ▾</Button>
      {open && (
        <div className="dropdown-menu compact" role="menu">
          {items.map((i) => (
            <button key={i.label} type="button" role="menuitem" className="dropdown-item" disabled={i.disabled} title={i.hint}
              onClick={() => { if (i.disabled) return; setOpen(false); i.run(); }}>
              <span>{i.label}</span><small>{i.hint}</small>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
