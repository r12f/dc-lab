import { isMultiFiber } from './connectors';
import type { CableEnd, CableMedia, CableType } from './types';

export const CABLE_TYPES: Record<CableType, string> = {
  'fiber-sm': 'Single-mode fiber (SMF)',
  'fiber-mm': 'Multimode fiber (MMF)',
  'copper-dac': 'DAC',
  aec: 'AEC',
  aoc: 'AOC',
  power: 'Power',
  other: 'Other',
};

/** Longer description shown in the inspector. */
export const CABLE_TYPE_DESCRIPTIONS: Record<CableType, string> = {
  'fiber-sm': 'Single-mode fiber patch / trunk',
  'fiber-mm': 'Multimode fiber patch / trunk',
  'copper-dac': 'Direct-attach copper, passive',
  aec: 'Active electrical cable: copper with retimers in each plug',
  aoc: 'Active optical cable: fiber with optics built into each plug',
  power: 'Power cord',
  other: 'Other',
};

export const isFiber = (t: CableType): boolean => t === 'fiber-sm' || t === 'fiber-mm';

/** DAC, AEC and AOC: plugs on both ends go straight into module cages (no transceiver). */
export const isDirectAttach = (t: CableType): boolean => t === 'copper-dac' || t === 'aec' || t === 'aoc';

/** Active cables draw power in each plug. */
export const isActiveCable = (t: CableType): boolean => t === 'aec' || t === 'aoc';

/** True only when `c` is an optical fiber cable (`fiber-sm` / `fiber-mm`) using `shuffle` fiber mapping. */
export const isFiberShuffle = (c: Pick<CableMedia, 'type' | 'mapping'>): boolean =>
  isFiber(c.type) && c.mapping === 'shuffle';

/** Strips fields that do not apply to `c.type` (active power, direct-attach speed, optical fiber counts / polarity / mapping, non-multi-fiber gender). */
export function normalizeCableForType(c: CableMedia): CableMedia {
  const fiber = isFiber(c.type);
  const direct = isDirectAttach(c.type);
  const active = isActiveCable(c.type);
  const stripEnd = (e: CableEnd): CableEnd => {
    if (!fiber) {
      if (e.fibers === undefined && e.gender === undefined) return e;
      const { fibers: _f, gender: _g, ...rest } = e;
      void _f;
      void _g;
      return rest;
    }
    if (!isMultiFiber(e.connector) && e.gender !== undefined) {
      const { gender: _g, ...rest } = e;
      void _g;
      return rest;
    }
    return e;
  };
  const next: CableMedia = {
    ...c,
    mapping: fiber ? c.mapping : 'straight',
    ends: { a: stripEnd(c.ends.a), b: stripEnd(c.ends.b) },
  };
  if (!active) delete next.powerWPerEnd;
  if (!direct) delete next.speedGbps;
  if (!fiber) {
    delete next.fiberCount;
    delete next.polarity;
  }
  return next;
}
