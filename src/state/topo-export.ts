import { create } from 'zustand';

/**
 * Session-level single-flight state for `Topo Builder` `Export Connections CSV` streaming downloads.
 *
 * Lives outside `TopoBomPane` component state so switching tabs (`Topo Builder <-> Rack Designer`) or switching
 * topologies mid-export keeps the in-flight progress percentage and re-entrancy lock intact, and cancels cleanly
 * when `setProject` (`New` / `Open` / `Reload`) replaces the active project.
 */
interface TopoExportState {
  progress: number | null;
  filename?: string;
  error?: string;
  /** Acquires the synchronous single-flight export lock and returns an `AbortController`, or `undefined` if already locked. */
  begin(filename: string): AbortController | undefined;
  /** Updates progress (`0..100`) only when `controller` still owns the active export session. */
  updateProgress(controller: AbortController, progress: number): void;
  /** Records a user-facing export failure message for `controller`'s session. */
  fail(controller: AbortController, message: string): void;
  /** Clears any displayed error message. */
  clearError(): void;
  /** Releases the single-flight lock when `controller`'s export finishes. */
  finish(controller: AbortController): void;
  /** Aborts any active background export and resets session state (called on project replacement). */
  cancel(): void;
}

let activeController: AbortController | null = null;

/** Synchronous single-flight check before React commits `progress` state. */
export function isTopoExportLocked(): boolean {
  return activeController !== null;
}

export const useTopoExport = create<TopoExportState>()((set) => ({
  progress: null,
  filename: undefined,
  error: undefined,
  begin: (filename) => {
    if (activeController !== null) return undefined;
    const controller = new AbortController();
    activeController = controller;
    set({ progress: 0, filename, error: undefined });
    return controller;
  },
  updateProgress: (controller, progress) => {
    if (activeController !== controller) return;
    set({ progress });
  },
  fail: (controller, message) => {
    if (activeController !== controller) return;
    set({ error: message });
  },
  clearError: () => set({ error: undefined }),
  finish: (controller) => {
    if (activeController !== controller) return;
    activeController = null;
    set({ progress: null, filename: undefined });
  },
  cancel: () => {
    const prev = activeController;
    activeController = null;
    prev?.abort();
    set({ progress: null, filename: undefined, error: undefined });
  },
}));
