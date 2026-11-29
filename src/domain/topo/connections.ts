import type { Library } from '../library/library';
import { formatGbps } from '../units';
import { expandVirtualLinks } from './expand';
import { orientLinkCable, topoHardware, type DevicePort, type GroupHardware } from './hardware';
import { portNumber, type VGroup, type VirtualTopo } from './virtual';

/** One concrete point-to-point port connection expanded from a virtual topology link spec. */
export interface PortConnection {
  /** 1-based connection number across the topology. */
  index: number;
  /** 0-based position of the generating link spec in `topo`. */
  linkIndex: number;
  linkName: string;
  fromDeviceId: string;
  fromGroup: string;
  fromRole: string;
  fromPool: string;
  fromPoolPort: string;
  /** Physical cage/lane on the source device (e.g. `"osfp/1"` or `"osfp/1 (lane a)"`), or `""` when unresolved. */
  fromDevicePort: string;
  fromMode: string;
  fromOpticId: string;
  fromOpticName: string;
  toDeviceId: string;
  toGroup: string;
  toRole: string;
  toPool: string;
  toPoolPort: string;
  /** Physical cage/lane on the destination device (e.g. `"osfp/1"` or `"osfp/1 (lane a)"`), or `""` when unresolved. */
  toDevicePort: string;
  toMode: string;
  toOpticId: string;
  toOpticName: string;
  /** Resolved link speed when both ends agree or a single end resolves a speed. */
  speedGbps: number | undefined;
  cableId: string;
  cableName: string;
}

export const CONNECTION_CSV_HEADERS = [
  'Index',
  'Link',
  'From Device',
  'From Group',
  'From Role',
  'From Pool',
  'From Pool Port',
  'From Device Port',
  'From Mode',
  'From Optic',
  'To Device',
  'To Group',
  'To Role',
  'To Pool',
  'To Pool Port',
  'To Device Port',
  'To Mode',
  'To Optic',
  'Speed',
  'Cable',
] as const;

function formatPhysicalPort(poolPort: string, dp: DevicePort | undefined): string {
  if (!dp) return '';
  if (dp.fanout <= 1) return dp.cage;
  const parsed = portNumber(poolPort);
  const lane = parsed?.lane !== undefined ? String.fromCharCode(97 + parsed.lane) : '';
  return lane ? `${dp.cage} (lane ${lane})` : dp.cage;
}

/**
 * Expand all virtual topology link specs into concrete end-to-end physical port connections.
 * When `link.cable` is unknown or fails `orientLinkCable`, `cableId` and `cableName` are left empty (`""`).
 */
export function expandTopoConnections(
  lib: Library,
  virtual: VirtualTopo,
  hardware: ReadonlyMap<string, GroupHardware> = topoHardware(lib, virtual),
  deviceIds?: ReadonlyMap<string, readonly string[]>,
): PortConnection[] {
  const groupByName = new Map(virtual.groups.map((g) => [g.name, g]));
  const expandedByLink = expandVirtualLinks(virtual.groups, virtual.links);

  const deviceIdOf = (group: VGroup, memberIdx: number): string => {
    const custom = deviceIds?.get(group.name)?.[memberIdx];
    return custom ? custom : `${group.name}-${memberIdx + 1}`;
  };

  const connections: PortConnection[] = [];

  for (const link of virtual.links) {
    const fromGroup = groupByName.get(link.from.group);
    const toGroup = groupByName.get(link.to.group);
    if (!fromGroup || !toGroup || link.perPair <= 0) continue;

    const pairs = expandedByLink.get(link) ?? [];
    if (!pairs.length) continue;

    const fromHw = hardware.get(fromGroup.name);
    const toHw = hardware.get(toGroup.name);
    const fromOpticId = fromGroup.poolOptics[link.from.ports] ?? '';
    const fromOpticName = fromOpticId ? (lib.optics.get(fromOpticId)?.name ?? fromOpticId) : '';
    const toOpticId = toGroup.poolOptics[link.to.ports] ?? '';
    const toOpticName = toOpticId ? (lib.optics.get(toOpticId)?.name ?? toOpticId) : '';

    const rawCableId = link.cable ?? '';
    const media = rawCableId ? lib.cableMedia.get(rawCableId) : undefined;
    const cableValid = !!media && !orientLinkCable(lib, virtual, link, media, hardware, pairs).problem;
    const cableId = cableValid ? rawCableId : '';
    const cableName = cableValid ? media.name : '';

    for (const pair of pairs) {
      const fromDp = pair.fromPoolPort ? fromHw?.ports.get(pair.fromPoolPort) : undefined;
      const toDp = pair.toPoolPort ? toHw?.ports.get(pair.toPoolPort) : undefined;
      const speedGbps =
        fromDp && toDp
          ? fromDp.speedGbps === toDp.speedGbps
            ? fromDp.speedGbps
            : undefined
          : (fromDp?.speedGbps ?? toDp?.speedGbps);

      connections.push({
        index: connections.length + 1,
        linkIndex: link.index,
        linkName: link.name,
        fromDeviceId: deviceIdOf(fromGroup, pair.fromMemberIdx),
        fromGroup: fromGroup.name,
        fromRole: fromGroup.role,
        fromPool: link.from.ports,
        fromPoolPort: pair.fromPoolPort,
        fromDevicePort: formatPhysicalPort(pair.fromPoolPort, fromDp),
        fromMode: fromDp?.mode ?? '',
        fromOpticId,
        fromOpticName,
        toDeviceId: deviceIdOf(toGroup, pair.toMemberIdx),
        toGroup: toGroup.name,
        toRole: toGroup.role,
        toPool: link.to.ports,
        toPoolPort: pair.toPoolPort,
        toDevicePort: formatPhysicalPort(pair.toPoolPort, toDp),
        toMode: toDp?.mode ?? '',
        toOpticId,
        toOpticName,
        speedGbps,
        cableId,
        cableName,
      });
    }
  }

  return connections;
}

/** Case-insensitive substring filter across link, device, group, role, port, mode, speed, optic, and cable fields. */
export function filterConnections(rows: readonly PortConnection[], query: string): PortConnection[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  const has = (s: string): boolean => s.length > 0 && s.toLowerCase().includes(q);
  return rows.filter((r) => {
    const speedLabel = r.speedGbps !== undefined ? formatGbps(r.speedGbps) : '';
    return (
      has(r.linkName) ||
      has(r.fromDeviceId) ||
      has(r.fromGroup) ||
      has(r.fromRole) ||
      has(r.fromPool) ||
      has(r.fromPoolPort) ||
      has(r.fromDevicePort) ||
      has(r.fromMode) ||
      has(r.fromOpticId) ||
      has(r.fromOpticName) ||
      has(r.toDeviceId) ||
      has(r.toGroup) ||
      has(r.toRole) ||
      has(r.toPool) ||
      has(r.toPoolPort) ||
      has(r.toDevicePort) ||
      has(r.toMode) ||
      has(r.toOpticId) ||
      has(r.toOpticName) ||
      has(speedLabel) ||
      has(r.cableId) ||
      has(r.cableName)
    );
  });
}

function escapeCsvCell(value: string | number): string {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Serialize connections to RFC-4180 CSV; appends a `Cable PN` column when `cablePnByLink` is provided (blank when `cableName` is empty). */
export function connectionsToCsv(
  rows: readonly PortConnection[],
  cablePnByLink?: ReadonlyMap<number, string>,
): string {
  const headers = cablePnByLink ? [...CONNECTION_CSV_HEADERS, 'Cable PN'] : CONNECTION_CSV_HEADERS;
  const lines: string[] = [headers.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    const cells: (string | number)[] = [
      r.index,
      r.linkName,
      r.fromDeviceId,
      r.fromGroup,
      r.fromRole,
      r.fromPool,
      r.fromPoolPort,
      r.fromDevicePort,
      r.fromMode,
      r.fromOpticName,
      r.toDeviceId,
      r.toGroup,
      r.toRole,
      r.toPool,
      r.toPoolPort,
      r.toDevicePort,
      r.toMode,
      r.toOpticName,
      r.speedGbps !== undefined ? formatGbps(r.speedGbps) : '',
      r.cableName,
    ];
    if (cablePnByLink) cells.push(r.cableName ? (cablePnByLink.get(r.linkIndex) ?? '') : '');
    lines.push(cells.map(escapeCsvCell).join(','));
  }
  return lines.join('\n');
}
