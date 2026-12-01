import type { Library } from '../library/library';
import type { CableType } from '../optics/types';
import { basePlacementId } from './placement';
import type { CableRun, RackDesign } from './types';

/** Device and cable-type filters of the Rack Designer canvas (session only, per design). */
export interface ViewFilter {
  /** Placement ids not shown. */
  hiddenDevices: ReadonlySet<string>;
  /** Cable items (media ids: a Y-cable, a shuffle, a DAC…) not shown. */
  hiddenCables: ReadonlySet<string>;
}

/** Top-level type of a run's cable; undefined for an unknown cable. */
export function runCableType(lib: Library, run: CableRun): CableType | undefined {
  return lib.cableMedia.get(run.mediaId)?.type;
}

/** A placement (or stacked copy instance) is shown when neither its instance id nor its base placement id is hidden. */
export function deviceShown(placementId: string, f: ViewFilter): boolean {
  return !f.hiddenDevices.has(placementId) && !f.hiddenDevices.has(basePlacementId(placementId));
}

/** A run is shown when every device it touches is shown and its cable item is shown. */
export function runShown(_lib: Library, run: CableRun, f: ViewFilter): boolean {
  if ([...run.from, ...run.to].some((e) => !deviceShown(e.placementId, f))) return false;
  return !f.hiddenCables.has(run.mediaId);
}

export const isUnfiltered = (f: ViewFilter) => f.hiddenDevices.size === 0 && f.hiddenCables.size === 0;

/**
 * Elevation filter: every device kept (hidden ones are drawn faded), only the shown runs. The same object when
 * nothing is filtered, so cached drawing data stays valid.
 */
export function visibleCables(lib: Library, design: RackDesign, f: ViewFilter): RackDesign {
  if (isUnfiltered(f)) return design;
  return { ...design, cables: design.cables.filter((c) => runShown(lib, c, f)) };
}

/**
 * Cabling view filter: hidden devices left out, and every run that touches one or whose cable item is hidden;
 * cross-rack marks of hidden devices left out. Drawing only; edits always go to the full design.
 */
export function visibleDesign(lib: Library, design: RackDesign, f: ViewFilter): RackDesign {
  if (isUnfiltered(f)) return design;
  return {
    ...design,
    placements: design.placements.filter((p) => deviceShown(p.id, f)),
    cables: design.cables.filter((c) => runShown(lib, c, f)),
    crossRack: design.crossRack?.filter((e) => deviceShown(e.placementId, f)),
  };
}
