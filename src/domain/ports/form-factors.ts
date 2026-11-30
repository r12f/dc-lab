/** Physical kind of a port. */
export type FormFactorKind = 'cage' | 'fiber' | 'copper' | 'power';

export interface FormFactorSpec {
  id: string;
  kind: FormFactorKind;
  /** Module form factors a cage accepts besides its own (backward compatibility). */
  accepts?: string[];
  /** Native per-port speed of a module of this form factor (Gbps), used for compat speed modes. */
  nativeGbps?: number;
}

const spec = (id: string, kind: FormFactorKind, nativeGbps?: number, accepts?: string[]): FormFactorSpec =>
  ({ id, kind, nativeGbps, accepts });

/** Registry of known form factors. Unknown ids are treated as cages that accept only themselves. */
export const FORM_FACTORS: FormFactorSpec[] = [
  spec('SFP', 'cage', 1),
  spec('SFP+', 'cage', 10, ['SFP']),
  spec('SFP28', 'cage', 25, ['SFP+', 'SFP']),
  spec('SFP56', 'cage', 50, ['SFP28', 'SFP+']),
  spec('SFP112', 'cage', 100, ['SFP56', 'SFP28', 'SFP+']),
  spec('QSFP+', 'cage', 40),
  spec('QSFP28', 'cage', 100, ['QSFP+']),
  spec('QSFP56', 'cage', 200, ['QSFP28', 'QSFP+']),
  spec('QSFP112', 'cage', 400, ['QSFP56', 'QSFP28', 'QSFP+']),
  spec('QSFP-DD', 'cage', 400, ['QSFP56', 'QSFP28', 'QSFP+']),
  spec('OSFP', 'cage', 800),
  spec('OSFP-XD', 'cage', 1600),
  spec('ELSFP', 'cage'),
  spec('LC', 'fiber'),
  spec('LC duplex', 'fiber'),
  spec('MDC', 'fiber'),
  spec('SC', 'fiber'),
  spec('FC', 'fiber'),
  spec('ST', 'fiber'),
  spec('CS', 'fiber'),
  spec('SN', 'fiber'),
  spec('MPO', 'fiber'),
  spec('MPO-8', 'fiber'),
  spec('MPO-12', 'fiber'),
  spec('MPO-16', 'fiber'),
  spec('MPO-24', 'fiber'),
  spec('MTP', 'fiber'),
  spec('MTP-8', 'fiber'),
  spec('MTP-12', 'fiber'),
  spec('MTP-16', 'fiber'),
  spec('MTP-24', 'fiber'),
  spec('MMC', 'fiber'),
  spec('MMC-16', 'fiber'),
  spec('RJ45', 'copper'),
  spec('C13', 'power'),
  spec('C19', 'power'),
  // Combination outlet: takes a C14 or a C20 plug.
  spec('C13/C19', 'power'),
  spec('C14', 'power'),
  spec('C20', 'power'),
];

export function formFactorSpec(id: string): FormFactorSpec {
  const trimmed = id.trim();
  const hit = FORM_FACTORS.find((f) => f.id.toLowerCase() === trimmed.toLowerCase());
  if (hit) return hit;
  if (/^(MPO|MTP|MMC)(?:$|-)/i.test(trimmed)) return { id, kind: 'fiber' };
  return { id, kind: 'cage' };
}

/** Module form factors that physically fit into a cage of `cage` (own form factor first). */
export function acceptedModules(cage: string): string[] {
  return [cage, ...(formFactorSpec(cage).accepts ?? [])];
}

export function moduleFits(cage: string, module: string): boolean {
  return acceptedModules(cage).some((f) => f.toLowerCase() === module.toLowerCase());
}

/**
 * Module heat sink: IHS (integrated, finned top) or RHS (riding heat sink on the host / cold plate). A cage
 * takes only its own kind — IHS and RHS do not mix. Unset = RHS (all modules below 800G are RHS).
 */
export type HeatSink = 'IHS' | 'RHS';
export const HEAT_SINKS: HeatSink[] = ['IHS', 'RHS'];

export function heatSinkOf(x: { heatSink?: HeatSink }): HeatSink {
  return x.heatSink ?? 'RHS';
}

export function isFiberConnector(id: string): boolean {
  return formFactorSpec(id).kind === 'fiber';
}
