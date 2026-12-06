import { useEffect } from 'react';
import { useAppStore } from '../state/store';
import { hasActiveEscapeLayer } from './escape-layer';

interface KeyEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

interface UndoRedoRegistry {
  readonly owners: Set<symbol>;
  readonly blockers: Set<symbol>;
  readonly onKeyDown: (event: Event) => void;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

const registries = new WeakMap<KeyEventTarget, UndoRedoRegistry>();

function resolveTarget(): KeyEventTarget | undefined {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    return window;
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    return document;
  }
  return undefined;
}

export function isTextEditableTarget(target: EventTarget | null | undefined): boolean {
  for (
    let cur = target as {
      tagName?: string;
      type?: string;
      isContentEditable?: boolean;
      getAttribute?: (name: string) => string | null;
      parentNode?: unknown;
    } | null | undefined;
    cur && typeof cur === 'object';
    cur = cur.parentNode as typeof cur
  ) {
    if (cur.isContentEditable === true || cur.getAttribute?.('contenteditable') === 'true') {
      return true;
    }
    const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const inputType = (cur.type || cur.getAttribute?.('type') || 'text').toLowerCase();
      if (!NON_TEXT_INPUT_TYPES.has(inputType)) return true;
    }
  }
  return false;
}

function getRegistry(target: KeyEventTarget): UndoRedoRegistry {
  let reg = registries.get(target);
  if (!reg) {
    const owners = new Set<symbol>();
    const blockers = new Set<symbol>();
    reg = {
      owners,
      blockers,
      onKeyDown: (event: Event) => {
        if (owners.size === 0 || blockers.size > 0) return;
        const ke = event as KeyboardEvent;
        if (ke.defaultPrevented || ke.isComposing || ke.altKey || !(ke.ctrlKey || ke.metaKey)) {
          return;
        }
        const key = typeof ke.key === 'string' ? ke.key.toLowerCase() : '';
        const isUndo = key === 'z' && !ke.shiftKey;
        const isRedo = (key === 'z' && ke.shiftKey) || (key === 'y' && !ke.shiftKey);
        if (!isUndo && !isRedo) return;
        if (hasActiveEscapeLayer('dialog')) return;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        if (isTextEditableTarget(ke.target) || isTextEditableTarget(activeEl)) {
          return;
        }
        ke.preventDefault?.();
        if (isUndo) useAppStore.getState().undo();
        else useAppStore.getState().redo();
      },
    };
    registries.set(target, reg);
  }
  return reg;
}

export function useUndoRedoShortcuts(active = true): void {
  useEffect(() => {
    if (!active) return;
    const target = resolveTarget();
    if (!target) return;
    const reg = getRegistry(target);
    const wasEmpty = reg.owners.size === 0;
    const token = Symbol('undo-redo-owner');
    reg.owners.add(token);
    if (wasEmpty) {
      target.addEventListener('keydown', reg.onKeyDown);
    }
    return () => {
      reg.owners.delete(token);
      if (reg.owners.size === 0) {
        target.removeEventListener('keydown', reg.onKeyDown);
      }
    };
  }, [active]);
}

export function useSuspendUndoRedoShortcuts(suspended: boolean): void {
  useEffect(() => {
    if (!suspended) return;
    const target = resolveTarget();
    if (!target) return;
    const reg = getRegistry(target);
    const token = Symbol('undo-redo-blocker');
    reg.blockers.add(token);
    return () => {
      reg.blockers.delete(token);
    };
  }, [suspended]);
}
