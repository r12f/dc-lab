import { memo, useState } from 'react';
import { validateProjectItemId, type ProjectItemKey } from '../domain/project/rename';
import { useAppStore } from '../state/store';
import { Field } from './fields';

export interface ItemIdFieldProps {
  itemKey: ProjectItemKey;
  itemId: string;
  label?: string;
  onRenamed?(oldId: string, newId: string): void;
}

/**
 * Inspector `Id` field for `rackDesigns`, `layouts`, and `topologies`:
 * edits a local draft, surfaces inline kebab-case / duplicate errors, and commits on `Enter` or `blur`
 * in a single undoable store step (`Escape` reverts the draft).
 */
export const ItemIdField = memo(function ItemIdField({
  itemKey,
  itemId,
  label = 'Id',
  onRenamed,
}: ItemIdFieldProps) {
  const items = useAppStore((s) => s.project[itemKey]);
  const renameItem = useAppStore((s) => s.renameItem);
  const [draft, setDraft] = useState(itemId);
  const [prevId, setPrevId] = useState(itemId);
  const [commitError, setCommitError] = useState<string | undefined>(undefined);

  if (itemId !== prevId) {
    setPrevId(itemId);
    setDraft(itemId);
    setCommitError(undefined);
  }

  const candidate = draft.trim();
  const liveProblem =
    candidate === itemId ? undefined : validateProjectItemId(items, itemId, candidate);
  const error = commitError ?? liveProblem;

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed === itemId) {
      if (draft !== itemId) setDraft(itemId);
      if (commitError !== undefined) setCommitError(undefined);
      return;
    }
    const problem = validateProjectItemId(items, itemId, trimmed);
    if (problem) {
      setCommitError(undefined);
      return;
    }
    const storeErr = renameItem(itemKey, itemId, trimmed);
    if (storeErr) {
      setCommitError(storeErr);
      return;
    }
    setDraft(trimmed);
    setCommitError(undefined);
    onRenamed?.(itemId, trimmed);
  };

  return (
    <div>
      <Field label={label}>
        <input
          aria-label={label}
          value={draft}
          aria-invalid={error ? true : undefined}
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            if (commitError !== undefined) setCommitError(undefined);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            } else if (e.key === 'Escape') {
              if (draft !== itemId || commitError !== undefined) {
                e.preventDefault();
                setDraft(itemId);
                setCommitError(undefined);
              }
            }
          }}
        />
      </Field>
      {error && <p className="error">{error}</p>}
    </div>
  );
});
