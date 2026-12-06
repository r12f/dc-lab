import { create } from 'zustand';
import type { TileRef } from '../domain/layout/assign';
import type { TraceSide } from '../domain/layout/topo-trace';

export type LayoutMode = 'plan' | 'cabling' | 'tracing';

export interface CrossSides {
  a?: string;
  b?: string;
}

export interface TraceSides {
  a?: TraceSide;
  b?: TraceSide;
}

export type LayoutSessionSelection =
  | { kind: 'tile'; tiles: TileRef[] }
  | { kind: 'assignment'; ids: string[] }
  | { kind: 'row' | 'aisle' | 'tray' | 'facility' | 'door'; ids: string[] };

export interface LayoutScopedState {
  key: string;
  coloIds: string[];
  sel?: LayoutSessionSelection;
  traceSides: TraceSides;
  sides: CrossSides;
}

const EMPTY_SCOPED: LayoutScopedState = {
  key: '',
  coloIds: [],
  traceSides: {},
  sides: {},
};

const EMPTY_HIDDEN = new Set<string>();

export function layoutSessionKeyOf(
  projectEpoch: number,
  layoutEpochs: Readonly<Record<string, number>>,
  layoutId: string,
): string {
  return `${projectEpoch}:${layoutId}:${Object.hasOwn(layoutEpochs, layoutId) ? layoutEpochs[layoutId] : 0}`;
}

export interface LayoutSessionData {
  mode: LayoutMode;
  hiddenView: Set<string>;
  picked?: string;
  coloByLayout: Record<string, string>;
  coloSubSelected: boolean;
  scoped: LayoutScopedState;
}

interface LayoutSessionState extends LayoutSessionData {
  setMode(mode: LayoutMode): void;
  setHiddenView(hiddenView: Set<string>): void;
  setPicked(picked: string | undefined): void;
  setColoForLayout(key: string, coloId: string): void;
  setColoSubSelected(coloSubSelected: boolean): void;
  updateScoped(key: string, patch: Partial<Omit<LayoutScopedState, 'key'>>): void;
  renameSessionKey(oldKey: string, newKey: string): void;
  clearProject(): void;
  resetView(): void;
  reset(): void;
}

const INITIAL_DATA: LayoutSessionData = {
  mode: 'plan',
  hiddenView: EMPTY_HIDDEN,
  picked: undefined,
  coloByLayout: {},
  coloSubSelected: false,
  scoped: EMPTY_SCOPED,
};

export const useLayoutSession = create<LayoutSessionState>()((set) => ({
  ...INITIAL_DATA,
  setMode: (mode) => set({ mode }),
  setHiddenView: (hiddenView) => set({ hiddenView }),
  setPicked: (picked) => set({ picked }),
  setColoForLayout: (key, coloId) =>
    set((s) => (s.coloByLayout[key] === coloId ? s : { coloByLayout: { ...s.coloByLayout, [key]: coloId } })),
  setColoSubSelected: (coloSubSelected) =>
    set((s) => (s.coloSubSelected === coloSubSelected ? s : { coloSubSelected })),
  updateScoped: (key, patch) =>
    set((s) => ({
      scoped: {
        ...(s.scoped.key === key ? s.scoped : { key, coloIds: [], traceSides: {}, sides: {} }),
        ...patch,
      },
    })),
  renameSessionKey: (oldKey, newKey) =>
    set((s) => {
      if (!oldKey || !newKey || oldKey === newKey) return s;
      const hasColo = Object.hasOwn(s.coloByLayout, oldKey);
      const hasScoped = s.scoped.key === oldKey;
      if (!hasColo && !hasScoped) return s;
      let coloByLayout = s.coloByLayout;
      if (hasColo) {
        const { [oldKey]: remembered, ...rest } = s.coloByLayout;
        coloByLayout = { ...rest, [newKey]: remembered! };
      }
      const scoped = hasScoped ? { ...s.scoped, key: newKey } : s.scoped;
      return { coloByLayout, scoped };
    }),
  clearProject: () =>
    set({
      coloByLayout: {},
      coloSubSelected: false,
      scoped: EMPTY_SCOPED,
      picked: undefined,
    }),
  resetView: () => set({ mode: 'plan', coloSubSelected: false }),
  reset: () => set({ ...INITIAL_DATA, hiddenView: new Set<string>() }),
}));
