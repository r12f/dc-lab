import { create } from 'zustand';
import type { TopoTrace } from '../domain/layout/topo-trace';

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
  clear: () => set({ traces: [], openId: undefined, offsets: {} }),
  rename: (id, name) => set((s) => ({ traces: s.traces.map((t) => (t.id === id ? { ...t, name } : t)) })),
  open: (openId) => set({ openId }),
  setOffset: (traceId, block, o) => set((s) => ({
    offsets: { ...s.offsets, [traceId]: { ...(Object.hasOwn(s.offsets, traceId) ? s.offsets[traceId] : {}), [block]: o } },
  })),
  resetOffsets: (traceId) => set((s) => ({ offsets: { ...s.offsets, [traceId]: {} } })),
}));
