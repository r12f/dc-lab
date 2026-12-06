import { useEffect, useRef } from 'react';

/**
 * Stacked UI layers that handle `Escape`, ordered from topmost transient overlay to base canvas selection:
 * 1. `dialog`: modal dialogs (`Generate DC Layout`, `Files changed on disk`, `Project load problems`)
 * 2. `menu`: dropdown / floating menus (`CheckMenu`, `DiagramMenu`, `TopoNewMenu`, `AddMenu`, `RecentFilesMenu`, `FloatingMenu`)
 * 3. `tooltip`: transient info tooltips (`InfoTip`)
 * 4. `maximize`: maximized canvas shell (`Restore panels (Esc)`)
 * 5. `selection`: active canvas/inspector selection (`Topo Builder` group/link, `Rack Designer` Cabling ports/run)
 */
export type EscapeLayer = 'dialog' | 'menu' | 'tooltip' | 'maximize' | 'selection';

/** Returning `false` declines the keystroke so lower active layers can still inspect it. */
export type EscapeHandler = (event: KeyboardEvent) => boolean | void;

const LAYER_PRIORITY: Record<EscapeLayer, number> = {
  dialog: 50,
  menu: 40,
  tooltip: 30,
  maximize: 20,
  selection: 10,
};

interface KeyEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

interface EscapeEntry {
  readonly id: number;
  readonly priority: number;
  readonly handle: EscapeHandler;
}

interface EscapeRegistry {
  nextId: number;
  readonly entries: Map<number, EscapeEntry>;
  readonly onKeyDown: (event: Event) => void;
}

const registries = new WeakMap<KeyEventTarget, EscapeRegistry>();

function resolveTarget(): KeyEventTarget | undefined {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    return window;
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    return document;
  }
  return undefined;
}

function getRegistry(target: KeyEventTarget): EscapeRegistry {
  let reg = registries.get(target);
  if (!reg) {
    const entries = new Map<number, EscapeEntry>();
    reg = {
      nextId: 1,
      entries,
      onKeyDown: (event: Event) => {
        const ke = event as KeyboardEvent;
        if (
          ke.key !== 'Escape' ||
          ke.defaultPrevented ||
          ke.isComposing ||
          ke.ctrlKey ||
          ke.altKey ||
          ke.metaKey
        ) {
          return;
        }
        const ordered = [...entries.values()].sort(
          (a, b) => b.priority - a.priority || b.id - a.id,
        );
        for (const entry of ordered) {
          if (!entries.has(entry.id)) continue;
          if (entry.handle(ke) !== false) {
            ke.preventDefault?.();
            return;
          }
        }
      },
    };
    registries.set(target, reg);
  }
  return reg;
}

export function hasActiveEscapeLayer(layer: EscapeLayer): boolean {
  const target = resolveTarget();
  if (!target) return false;
  const reg = registries.get(target);
  if (!reg) return false;
  const priority = LAYER_PRIORITY[layer];
  for (const entry of reg.entries.values()) {
    if (entry.priority === priority) return true;
  }
  return false;
}

export function isEditableEscapeTarget(target: EventTarget | null | undefined): boolean {
  for (
    let cur = target as {
      tagName?: string;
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
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true;
    }
  }
  return false;
}

export function isInsideHiddenAncestor(node: unknown): boolean {
  for (
    let cur = node as {
      hidden?: boolean;
      hasAttribute?: (name: string) => boolean;
      parentNode?: unknown;
    } | null | undefined;
    cur && typeof cur === 'object';
    cur = cur.parentNode as typeof cur
  ) {
    if (cur.hidden === true || cur.hasAttribute?.('hidden') === true) {
      return true;
    }
  }
  return false;
}

/**
 * Registers an `Escape` handler at `layer` while `active` is `true`.
 * A single `Escape` keystroke invokes only the highest-priority active handler (most recently mounted on ties).
 */
export function useEscapeLayer(layer: EscapeLayer, active: boolean, onEscape: EscapeHandler): void {
  const handlerRef = useRef<EscapeHandler>(onEscape);
  handlerRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const target = resolveTarget();
    if (!target) return;
    const reg = getRegistry(target);
    const wasEmpty = reg.entries.size === 0;
    const id = reg.nextId++;
    reg.entries.set(id, {
      id,
      priority: LAYER_PRIORITY[layer],
      handle: (event) => handlerRef.current(event),
    });
    if (wasEmpty) {
      target.addEventListener('keydown', reg.onKeyDown);
    }
    return () => {
      reg.entries.delete(id);
      if (reg.entries.size === 0) {
        target.removeEventListener('keydown', reg.onKeyDown);
      }
    };
  }, [layer, active]);
}
