import { useEffect } from 'react';

interface WheelEventTarget {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
}

interface NumberInputLike {
  tagName?: string;
  type?: string;
  disabled?: boolean;
  readOnly?: boolean;
  getAttribute?: (name: string) => string | null;
}

interface WheelGuardRegistry {
  readonly owners: Set<symbol>;
  readonly pending: Map<NumberInputLike, ReturnType<typeof setTimeout>>;
  readonly onWheel: (event: Event) => void;
  readonly onRestore: () => void;
  readonly restoreAll: () => void;
}

const registries = new WeakMap<WheelEventTarget, WheelGuardRegistry>();

function resolveTarget(): WheelEventTarget | undefined {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    return window;
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    return document;
  }
  return undefined;
}

function isEditableNumberInput(el: unknown): el is NumberInputLike {
  if (!el || typeof el !== 'object') return false;
  const candidate = el as NumberInputLike;
  if (typeof candidate.tagName !== 'string' || candidate.tagName.toUpperCase() !== 'INPUT') {
    return false;
  }
  if (candidate.disabled) return false;
  const inputType = (candidate.type || candidate.getAttribute?.('type') || '').toLowerCase();
  return inputType === 'number';
}

function getRegistry(target: WheelEventTarget): WheelGuardRegistry {
  let reg = registries.get(target);
  if (!reg) {
    const owners = new Set<symbol>();
    const pending = new Map<NumberInputLike, ReturnType<typeof setTimeout>>();

    const restoreInput = (el: NumberInputLike) => {
      const timer = pending.get(el);
      if (timer === undefined) return;
      clearTimeout(timer);
      pending.delete(el);
      el.readOnly = false;
    };

    const restoreAll = () => {
      for (const [el, timer] of pending) {
        clearTimeout(timer);
        el.readOnly = false;
      }
      pending.clear();
    };

    reg = {
      owners,
      pending,
      restoreAll,
      onWheel: (event: Event) => {
        if (owners.size === 0 || typeof document === 'undefined') return;
        const active = document.activeElement;
        if (!isEditableNumberInput(active) || event.target !== active) return;
        if (active.readOnly && !pending.has(active)) return;
        const prev = pending.get(active);
        if (prev !== undefined) clearTimeout(prev);
        active.readOnly = true;
        // Restoring on a macrotask rather than a microtask keeps readOnly set through the browser's
        // wheel default action so the panel scrolls without stepping the value or blurring partial drafts.
        pending.set(
          active,
          setTimeout(() => restoreInput(active), 0),
        );
      },
      onRestore: () => {
        if (pending.size > 0) restoreAll();
      },
    };
    registries.set(target, reg);
  }
  return reg;
}

export function useDisableNumberInputWheel(active = true): void {
  useEffect(() => {
    if (!active) return;
    const target = resolveTarget();
    if (!target) return;
    const reg = getRegistry(target);
    const wasEmpty = reg.owners.size === 0;
    const token = Symbol('number-input-wheel-owner');
    reg.owners.add(token);
    if (wasEmpty) {
      target.addEventListener('wheel', reg.onWheel, { capture: true, passive: true });
      target.addEventListener('keydown', reg.onRestore, true);
      target.addEventListener('beforeinput', reg.onRestore, true);
      target.addEventListener('pointerdown', reg.onRestore, true);
      target.addEventListener('focusout', reg.onRestore, true);
    }
    return () => {
      reg.owners.delete(token);
      if (reg.owners.size === 0) {
        target.removeEventListener('wheel', reg.onWheel, true);
        target.removeEventListener('keydown', reg.onRestore, true);
        target.removeEventListener('beforeinput', reg.onRestore, true);
        target.removeEventListener('pointerdown', reg.onRestore, true);
        target.removeEventListener('focusout', reg.onRestore, true);
        reg.restoreAll();
      }
    };
  }, [active]);
}
