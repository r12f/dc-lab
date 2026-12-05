import { uniqueId } from '../ids';
import { isMultiFiber } from '../optics/connectors';
import { formFactorSpec } from '../ports/form-factors';
import { ROLE_TRAITS } from './roles';
import type { DeviceDefinition, PortGroup, PortFace } from './types';

export interface PortRef {
  groupId: string;
  index: number;
}

export function formatPortRef(ref: PortRef): string {
  return `${ref.groupId}/${ref.index}`;
}

export function parsePortRef(text: string): PortRef | undefined {
  const m = /^(.+)\/(\d+)$/.exec(text);
  return m ? { groupId: m[1], index: Number(m[2]) } : undefined;
}

/** Port group id of a device's PSU power inlets (derived from `psus`, not stored in `ports`). */
export const PSU_GROUP_ID = 'psu';

/**
 * The PSU power inlets as a rear port group ("psu/1".."psu/n", form factor = inlet, e.g. C14 / C20), so power
 * cords connect like any other cable. Busbar-fed devices have no cordable inlet.
 */
export function powerInletGroup(device: DeviceDefinition): PortGroup | undefined {
  const p = device.psus;
  if (!p || p.count <= 0 || !p.inlet || /busbar/i.test(p.inlet)) return undefined;
  return { id: PSU_GROUP_ID, label: 'PSU', role: 'inlet', formFactor: p.inlet, count: p.count, speedGbps: 0, lanes: 0, face: 'rear', rows: 1, breakoutModes: [] };
}

/**
 * Grid cell (column, row; row 0 = top) of the i-th port (0-based) of a group: column-major over `rows` (or
 * row-major with `fill`), skipping `holes`; `bottomUp` puts the first row at the bottom.
 */
export function portCell(g: PortGroup, i: number, rows = Math.max(1, g.rows)): { col: number; row: number } {
  const holes = new Set(g.holes ?? []);
  let cell = -1;
  for (let n = 0; n <= i; n++) do cell++; while (holes.has(cell));
  let col: number;
  let row: number;
  if (g.fill === 'row-major') {
    const cols = Math.max(1, Math.ceil((g.count + holes.size) / rows));
    row = Math.floor(cell / cols);
    col = cell % cols;
  } else {
    col = Math.floor(cell / rows);
    row = cell % rows;
  }
  if (g.rightToLeft) col = groupCols({ ...g, rightToLeft: undefined }, rows) - 1 - col;
  return { col, row: g.bottomUp ? rows - 1 - row : row };
}

/** True when a port's connectors stand one above the other (`stacked`, `stacked-top-down`), not side by side. */
export function isStackedLayout(g: Pick<PortGroup, 'connectorLayout'>): boolean {
  return g.connectorLayout === 'stacked' || g.connectorLayout === 'stacked-top-down';
}

/**
 * Row from the top (0-based) of connector `k` (1-based) among a port's `n` stacked connectors: `stacked` counts
 * upward (connector 1 at the bottom), `stacked-top-down` downward (connector 1 at the top). Every view that draws
 * stacked connectors (faceplate, cabling view, cross-rack and trace pickers) places them by this.
 */
export function stackedConnectorRow(g: Pick<PortGroup, 'connectorLayout'>, k: number, n: number): number {
  return g.connectorLayout === 'stacked-top-down' ? k - 1 : n - k;
}

/**
 * Display name of port `index` (1-based) of a group: a plain number, or with `subPorts` a number + letter
 * (subPorts 4: 1A 1B 1C 1D 2A…), counting from `firstNumber`; `portNumbers` overrides the number of each port.
 * Port refs stay `group/index`.
 */
export function portName(g: PortGroup, index: number): string {
  const first = g.firstNumber ?? 1;
  const sub = g.subPorts ?? 1;
  const printed = g.portNumbers?.[index - 1];
  if (printed !== undefined) return String(first - 1 + printed);
  if (sub <= 1) return String(first - 1 + index);
  const i = index - 1;
  return `${first + Math.floor(i / sub)}${String.fromCharCode(65 + (i % sub))}`;
}

/** Groups of one face in drawing order, left to right: a face whose groups are all mirrored runs right to left. */
export function drawOrder(groups: PortGroup[]): PortGroup[] {
  return groups.length && groups.every((g) => g.rightToLeft) ? [...groups].reverse() : groups;
}

/** Groups (in drawing order) split into face rows, top row first (`faceRow`, default 0); empty rows dropped. */
export function faceRows(groups: PortGroup[]): PortGroup[][] {
  const rows = new Map<number, PortGroup[]>();
  for (const g of groups) {
    const r = g.faceRow ?? 0;
    rows.set(r, [...(rows.get(r) ?? []), g]);
  }
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, gs]) => gs);
}

/** Number of grid columns a group spans (holes included). */
export function groupCols(g: PortGroup, rows = Math.max(1, g.rows)): number {
  if (!g.count) return 0;
  if (g.fill === 'row-major') return Math.max(1, Math.ceil((g.count + (g.holes?.length ?? 0)) / rows));
  // Mirroring moves the last port to column 0, so measure the unmirrored grid.
  return portCell({ ...g, rightToLeft: undefined }, g.count - 1, rows).col + 1;
}

export function findGroup(device: DeviceDefinition, groupId: string): PortGroup | undefined {
  return device.ports.find((g) => g.id === groupId) ?? (groupId === PSU_GROUP_ID ? powerInletGroup(device) : undefined);
}

/** True when `portRef` (`group/index`) resolves to an existing port (`1 <= index <= group.count`) on `device` (including derived pass-through twins and cordable PSU inlets). */
export function hasPort(device: DeviceDefinition, portRef: string): boolean {
  const ref = parsePortRef(portRef);
  if (!ref || !Number.isInteger(ref.index) || ref.index < 1) return false;
  const group = findGroup(withPassThrough(device), ref.groupId);
  return Boolean(group && ref.index <= group.count);
}

/** Every cable-connectable group on a face: the device's port groups plus its PSU inlets (rear). */
export function cableGroupsOnFace(device: DeviceDefinition, face: PortFace): PortGroup[] {
  const inlets = powerInletGroup(device);
  return [...groupsOnFace(device, face), ...(inlets && inlets.face === face ? [inlets] : [])];
}

/** Every port reference of a device, in group order. */
export function allPortRefs(device: DeviceDefinition): string[] {
  return device.ports.flatMap((g) =>
    Array.from({ length: g.count }, (_, i) => formatPortRef({ groupId: g.id, index: i + 1 })),
  );
}

/** Every cable-connectable port reference of a device: its port groups plus its PSU inlets (`psu/1..n`). */
export function cablePortRefs(device: DeviceDefinition): string[] {
  const inlets = powerInletGroup(device);
  return [...device.ports, ...(inlets ? [inlets] : [])].flatMap((g) =>
    Array.from({ length: g.count }, (_, i) => formatPortRef({ groupId: g.id, index: i + 1 })),
  );
}

export function groupsOnFace(device: DeviceDefinition, face: PortFace): PortGroup[] {
  return device.ports.filter((g) => g.face === face);
}

export function totalPorts(device: DeviceDefinition): number {
  return device.ports.reduce((n, g) => n + g.count, 0);
}

export function totalBandwidthGbps(device: DeviceDefinition): number {
  return device.ports.reduce((n, g) => n + g.count * g.speedGbps, 0);
}

/** Switching capacity: data ports only (mgmt/console/service/laser excluded), e.g. 64x800G = 51200. */
export function dataBandwidthGbps(device: DeviceDefinition): number {
  return device.ports.filter((g) => g.role === 'data').reduce((n, g) => n + g.count * g.speedGbps, 0);
}

/**
 * Sidebar order of an item type: switches by data bandwidth, highest first (ties by name);
 * other categories by name (undefined).
 */
export function deviceSortKey(device: DeviceDefinition): number | undefined {
  return device.category === 'switch' ? -dataBandwidthGbps(device) : undefined;
}

/** True when a port group physically supports breakout modes (pluggable role on a cage or CPO/NPO optical engine). */
export function supportsBreakoutModes(g: Pick<PortGroup, 'role' | 'formFactor' | 'opticalEngine'>): boolean {
  if (!ROLE_TRAITS[g.role].pluggable) return false;
  const kind = formFactorSpec(g.formFactor).kind;
  return kind === 'cage' || (kind === 'fiber' && !!g.opticalEngine);
}

/** True when a port group exposes configurable speed, reach, or module settings in Breakout profiles (excludes passive fiber adapters and derived pass-through twins). */
export function supportsProfileSettings(
  g: Pick<PortGroup, 'role' | 'formFactor' | 'opticalEngine' | 'passThroughOf'>,
): boolean {
  if (g.passThroughOf) return false;
  return g.role === 'laser' || supportsBreakoutModes(g);
}

/** Strips hidden role / form-factor / engine fields from a port group so hidden settings never trigger stale validation errors. */
export function normalizePortGroup(g: PortGroup): PortGroup {
  const pluggable = ROLE_TRAITS[g.role].pluggable;
  const kind = formFactorSpec(g.formFactor).kind;
  const isFiber = kind === 'fiber';
  const hasCableGender = isFiber && isMultiFiber(g.formFactor);
  const isCage = kind === 'cage';
  const keepEngine = isFiber ? g.opticalEngine : undefined;
  const keepReaches = isFiber && keepEngine ? g.reaches : undefined;
  const keepHeatSink = (pluggable || g.role === 'laser') && isCage ? g.heatSink : undefined;
  const keepBreakout = supportsBreakoutModes({ role: g.role, formFactor: g.formFactor, opticalEngine: keepEngine })
    ? g.breakoutModes
    : [];
  const keepCableGender = hasCableGender ? g.cableGender : undefined;
  const keepConnectorsPerPort = isFiber ? g.connectorsPerPort : undefined;
  const keepConnectorLayout = isFiber ? g.connectorLayout : undefined;
  const keepPassThrough = g.passThrough
    ? hasCableGender && g.passThrough.rearCableGender !== undefined
      ? g.passThrough
      : 'rearCableGender' in g.passThrough
        ? {
            rearId: g.passThrough.rearId,
            ...(g.passThrough.rearLabel !== undefined ? { rearLabel: g.passThrough.rearLabel } : {}),
          }
        : g.passThrough
    : undefined;
  const isOutlet = g.role === 'outlet';
  const keepBank = isOutlet ? g.bank : undefined;
  const keepPhase = isOutlet ? g.phase : undefined;
  const keepBreakerA = isOutlet ? g.breakerA : undefined;

  if (
    keepEngine === g.opticalEngine &&
    keepReaches === g.reaches &&
    keepHeatSink === g.heatSink &&
    (keepBreakout === g.breakoutModes || (keepBreakout.length === 0 && g.breakoutModes.length === 0)) &&
    (keepCableGender !== undefined ? keepCableGender === g.cableGender : !('cableGender' in g)) &&
    keepConnectorsPerPort === g.connectorsPerPort &&
    keepConnectorLayout === g.connectorLayout &&
    keepPassThrough === g.passThrough &&
    keepBank === g.bank &&
    keepPhase === g.phase &&
    keepBreakerA === g.breakerA
  ) {
    return g;
  }

  const {
    opticalEngine: _oe,
    reaches: _re,
    heatSink: _hs,
    cableGender: _cg,
    connectorsPerPort: _cpp,
    connectorLayout: _cl,
    passThrough: _pt,
    bank: _bk,
    phase: _ph,
    breakerA: _ba,
    ...rest
  } = g;
  void _oe; void _re; void _hs; void _cg; void _cpp; void _cl; void _pt; void _bk; void _ph; void _ba;

  return {
    ...rest,
    breakoutModes: keepBreakout,
    ...(keepEngine !== undefined ? { opticalEngine: keepEngine } : {}),
    ...(keepReaches !== undefined ? { reaches: keepReaches } : {}),
    ...(keepHeatSink !== undefined ? { heatSink: keepHeatSink } : {}),
    ...(keepCableGender !== undefined ? { cableGender: keepCableGender } : {}),
    ...(keepConnectorsPerPort !== undefined ? { connectorsPerPort: keepConnectorsPerPort } : {}),
    ...(keepConnectorLayout !== undefined ? { connectorLayout: keepConnectorLayout } : {}),
    ...(keepPassThrough !== undefined ? { passThrough: keepPassThrough } : {}),
    ...(keepBank !== undefined ? { bank: keepBank } : {}),
    ...(keepPhase !== undefined ? { phase: keepPhase } : {}),
    ...(keepBreakerA !== undefined ? { breakerA: keepBreakerA } : {}),
  };
}

/** The other face of a pass-through group: same grid and numbering, opposite face, mirrored left to right. */
export function passThroughTwin(g: PortGroup, resolvedId?: string): PortGroup | undefined {
  const pt = g.passThrough;
  if (!pt) return undefined;
  const { passThrough: _p, cableGender: _cg, ...rest } = g;
  void _p;
  void _cg;
  const twinId = resolvedId ?? (pt.rearId.trim() || `${g.id}-r`);
  const twinGender = isMultiFiber(g.formFactor) ? (pt.rearCableGender ?? g.cableGender) : undefined;
  return {
    ...rest, id: twinId, label: pt.rearLabel ?? g.label,
    face: g.face === 'front' ? 'rear' : 'front', rightToLeft: g.rightToLeft ? undefined : true,
    ...(twinGender !== undefined ? { cableGender: twinGender } : {}), passThroughOf: g.id,
  };
}

/** A device with the derived twin groups of its pass-through groups added (idempotent, with collision-free ids). */
export function withPassThrough<T extends { ports: PortGroup[] }>(device: T): T {
  if (!device.ports.some((g) => g.passThrough) || device.ports.some((g) => g.passThroughOf)) return device;
  const taken = new Set<string>([PSU_GROUP_ID, ...device.ports.map((g) => g.id)]);
  const twins: PortGroup[] = [];
  for (const g of device.ports) {
    if (!g.passThrough) continue;
    const desired = g.passThrough.rearId.trim() || `${g.id}-r`;
    const twinId = taken.has(desired) ? uniqueId(desired, taken) : desired;
    taken.add(twinId);
    const twin = passThroughTwin(g, twinId);
    if (twin) twins.push(twin);
  }
  return { ...device, ports: [...device.ports, ...twins] };
}

/** A device as stored: derived pass-through twins removed. */
export function withoutPassThroughTwins<T extends { ports: PortGroup[] }>(device: T): T {
  return device.ports.some((g) => g.passThroughOf) ? { ...device, ports: device.ports.filter((g) => !g.passThroughOf) } : device;
}

/** Port on the other face of a pass-through port (`fm1/3` <-> `rm1/3`), or undefined for a normal port. */
export function passThroughPeer(device: DeviceDefinition, portRef: string): string | undefined {
  const r = parsePortRef(portRef);
  const expanded = withPassThrough(device);
  const g = r && expanded.ports.find((x) => x.id === r.groupId);
  if (!r || !g) return undefined;
  if (g.passThrough) {
    const twin = expanded.ports.find((x) => x.passThroughOf === g.id);
    return formatPortRef({ groupId: twin?.id ?? (g.passThrough.rearId.trim() || `${g.id}-r`), index: r.index });
  }
  if (g.passThroughOf) return formatPortRef({ groupId: g.passThroughOf, index: r.index });
  return undefined;
}
