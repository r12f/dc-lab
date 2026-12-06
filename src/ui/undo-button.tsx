import { useAppStore } from '../state/store';
import { Button } from './button';

export function UndoButton() {
  const canUndo = useAppStore((s) => s.past.length > 0);
  const undo = useAppStore((s) => s.undo);
  return (
    <Button disabled={!canUndo} title="Undo (Ctrl+Z)" onClick={undo}>
      Undo
    </Button>
  );
}
