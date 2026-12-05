import { create } from 'zustand';
import type { Library } from '../domain/library/library';
import type { DesignLookup } from '../domain/layout/tiles';
import type { DcLayout } from '../domain/layout/types';
import { reconcileTrace, type TopoTrace } from '../domain/layout/topo-trace';

/** Drag offset of a top-level block of a trace drawing. */
export interface BlockOffset { dx: number; dy: number }

/** Topo traces of the session (not saved in the project), the one shown on the canvas, and dragged block offsets. */
interface TraceState {
  traces: TopoTrace[];
  openId?: string;
  /** trace id -> top-level block key -> offset from its automatic position. */
  offsets: Record<string, Record<string, BlockOffset>>;
  /** Trace drawings leave out pass-through devices (fiber housings, patch panels), linking through them. */
  hidePass: boolean;
  setHidePass(on: boolean): void;
  add(t: TopoTrace): void;
  remove(id: string): void;
  removeLayout(layoutId: string): void;
  renameLayout(oldId: string, newId: string): void;
  reconcile(lib: Library, designs: DesignLookup, layouts: readonly DcLayout[]): void;
  clear(): void;
  rename(id: string, name: string): void;
  open(id: string | undefined): void;
  setOffset(traceId: string, block: string, o: BlockOffset): void;
  resetOffsets(traceId: string): void;
}

export const useTraces = create<TraceState>()((set) => ({
  traces: [],
  offsets: {},
  hidePass: false,
  setHidePass: (hidePass) => set({ hidePass }),
  add: (t) => set((s) => ({ traces: [...s.traces, t], openId: t.id })),
  remove: (id) => set((s) => {
    const offsets = Object.fromEntries(Object.entries(s.offsets).filter(([k]) => k !== id));
    return { traces: s.traces.filter((t) => t.id !== id), openId: s.openId === id ? undefined : s.openId, offsets };
  }),
  removeLayout: (layoutId) => set((s) => {
    const removedIds = new Set(s.traces.filter((t) => t.layoutId === layoutId).map((t) => t.id));
    if (!removedIds.size) return s;
    const offsets = Object.fromEntries(Object.entries(s.offsets).filter(([k]) => !removedIds.has(k)));
    return {
      traces: s.traces.filter((t) => t.layoutId !== layoutId),
      openId: s.openId !== undefined && removedIds.has(s.openId) ? undefined : s.openId,
      offsets,
    };
  }),
  renameLayout: (oldId, newId) =>
    set((s) => {
      if (!oldId || !newId || oldId === newId || !s.traces.some((t) => t.layoutId === oldId)) return s;
      return {
        traces: s.traces.map((t) => (t.layoutId === oldId ? { ...t, layoutId: newId } : t)),
      };
    }),
  reconcile: (lib, designs, layouts) =>
    set((s) => {
      if (!s.traces.length) return s;
      const byLayout = new Map(layouts.map((l) => [l.id, l]));
      const nextTraces: TopoTrace[] = [];
      const removedIds = new Set<string>();
      let changed = false;
      for (const t of s.traces) {
        const layout = byLayout.get(t.layoutId);
        const next = layout ? reconcileTrace(lib, designs, layout, t) : undefined;
        if (!next) {
          removedIds.add(t.id);
          changed = true;
        } else {
          if (next !== t) changed = true;
          nextTraces.push(next);
        }
      }
      if (!changed) return s;
      const offsets = removedIds.size
        ? Object.fromEntries(Object.entries(s.offsets).filter(([k]) => !removedIds.has(k)))
        : s.offsets;
      return {
        traces: nextTraces,
        openId: s.openId !== undefined && removedIds.has(s.openId) ? undefined : s.openId,
        offsets,
      };
    }),
  clear: () => set({ traces: [], openId: undefined, offsets: {} }),
  rename: (id, name) => set((s) => ({ traces: s.traces.map((t) => (t.id === id ? { ...t, name, customName: true } : t)) })),
  open: (openId) => set({ openId }),
  setOffset: (traceId, block, o) =>
    set((s) => {
      const prev = Object.hasOwn(s.offsets, traceId) ? s.offsets[traceId] : undefined;
      const dx = Number.isFinite(o.dx) ? o.dx || 0 : 0;
      const dy = Number.isFinite(o.dy) ? o.dy || 0 : 0;
      if (dx === 0 && dy === 0) {
        if (!prev || !Object.hasOwn(prev, block)) return s;
        const rest = { ...prev };
        delete rest[block];
        return { offsets: { ...s.offsets, [traceId]: rest } };
      }
      if (prev && Object.hasOwn(prev, block) && prev[block].dx === dx && prev[block].dy === dy) {
        return s;
      }
      return {
        offsets: { ...s.offsets, [traceId]: { ...prev, [block]: { dx, dy } } },
      };
    }),
  resetOffsets: (traceId) => set((s) => ({ offsets: { ...s.offsets, [traceId]: {} } })),
}));
