import type { Library } from '../library/library';
import { formatGbps } from '../units';
import { expandVirtualLinks } from './expand';
import {
  assignLinkCableInstanceIds,
  resolveLinkCablePrefixes,
  topoHardware,
  type DevicePort,
  type GroupHardware,
} from './hardware';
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
  /** Globally unique physical cable assembly ID (`<linkPrefix>-<paddedSeq>`, or `"; "`-joined IDs when `perCable < 1`). */
  cableInstanceId: string;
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
  'Cable ID',
  'Cable',
] as const;

/**
 * Interactive UI cap for synchronous per-port `Export Connections CSV` expansion.
 * Above 100,000 links (~25 MB CSV), hyperscale virtual fabrics (millions of links) use `Export BOM CSV` instead
 * of materializing millions of per-port rows on the browser main thread.
 */
export const MAX_EXPORT_CONNECTIONS_LINKS = 100_000;

/** Safe ceiling below V8's `0x1ffffff8` (536,870,888 UTF-16 code units) maximum single-string length. */
export const MAX_SINGLE_CSV_STRING_CHARS = 500_000_000;

const DEFAULT_CSV_CHUNK_ROWS = 16_384;

function formatPhysicalPort(poolPort: string, dp: DevicePort | undefined): string {
  if (!dp) return '';
  if (dp.fanout <= 1) return dp.cage;
  const parsed = portNumber(poolPort);
  const lane = parsed?.lane !== undefined ? String.fromCharCode(97 + parsed.lane) : '';
  return lane ? `${dp.cage} (lane ${lane})` : dp.cage;
}

/**
 * Expand all virtual topology link specs into concrete end-to-end physical port connections.
 * Assigns globally unique physical `cableInstanceId`s (`<linkPrefix>-<paddedSeq>`) shared across co-bundled connections;
 * when `link.cable` is unset, unknown, or fails `orientLinkCable`, `cableInstanceId`, `cableId`, and `cableName` are `""`.
 */
export function expandTopoConnections(
  lib: Library,
  virtual: VirtualTopo,
  hardware: ReadonlyMap<string, GroupHardware> = topoHardware(lib, virtual),
  deviceIds?: ReadonlyMap<string, readonly string[]>,
): PortConnection[] {
  const groupByName = new Map(virtual.groups.map((g) => [g.name, g]));
  const expandedByLink = expandVirtualLinks(virtual.groups, virtual.links);
  const prefixes = resolveLinkCablePrefixes(virtual.links);

  const deviceIdOf = (group: VGroup, memberIdx: number): string => {
    const custom = deviceIds?.get(group.name)?.[memberIdx];
    return custom ? custom : `${group.name}-${memberIdx + 1}`;
  };

  const connections: PortConnection[] = [];

  for (let lPos = 0; lPos < virtual.links.length; lPos++) {
    const link = virtual.links[lPos];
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
    const prefix = prefixes[lPos] ?? (link.name.trim() || `link-${link.index + 1}`);
    const assigned = media
      ? assignLinkCableInstanceIds(lib, virtual, link, media, hardware, pairs, prefix)
      : { valid: false, ids: new Array<string>(pairs.length).fill(''), qty: 0 };
    const cableId = assigned.valid && media ? rawCableId : '';
    const cableName = assigned.valid && media ? media.name : '';

    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      const fromDp = pair.fromPoolPort ? fromHw?.ports.get(pair.fromPoolPort) : undefined;
      const toDp = pair.toPoolPort ? toHw?.ports.get(pair.toPoolPort) : undefined;
      const fromSpeed = fromDp && fromDp.speedGbps > 0 ? fromDp.speedGbps : undefined;
      const toSpeed = toDp && toDp.speedGbps > 0 ? toDp.speedGbps : undefined;
      const speedGbps =
        fromSpeed !== undefined && toSpeed !== undefined
          ? fromSpeed === toSpeed
            ? fromSpeed
            : undefined
          : (fromSpeed ?? toSpeed);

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
        cableInstanceId: assigned.ids[i] ?? '',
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
      has(r.cableInstanceId) ||
      has(r.cableId) ||
      has(r.cableName)
    );
  });
}

function escapeCsvStr(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 44 || c === 34 || c === 10 || c === 13) {
      return `"${s.replace(/"/g, '""')}"`;
    }
  }
  return s;
}

/**
 * Serialize connections into bounded RFC-4180 CSV string chunks (`BlobPart[]` whose concatenation `chunks.join('')`
 * equals the full CSV text) so multi-hundred-thousand-row exports never allocate a single string near V8's 512 MB limit.
 */
export function connectionsToCsvChunks(
  rows: readonly PortConnection[],
  cablePnByLink?: ReadonlyMap<number, string>,
  rowsPerChunk = DEFAULT_CSV_CHUNK_ROWS,
): string[] {
  const step = Math.max(1, Math.trunc(rowsPerChunk));
  const headerLine = cablePnByLink
    ? `${CONNECTION_CSV_HEADERS.join(',')},Cable PN`
    : CONNECTION_CSV_HEADERS.join(',');
  const chunks: string[] = [headerLine];
  if (rows.length === 0) return chunks;

  const speedCache = new Map<number, string>();
  const pnCache = cablePnByLink ? new Map<number, string>() : undefined;
  const formatSpeed = (gbps: number | undefined): string => {
    if (gbps === undefined) return '';
    let s = speedCache.get(gbps);
    if (s === undefined) {
      s = escapeCsvStr(formatGbps(gbps));
      speedCache.set(gbps, s);
    }
    return s;
  };
  const formatPn = (linkIndex: number, cableName: string): string => {
    if (!cablePnByLink || !cableName) return '';
    let s = pnCache!.get(linkIndex);
    if (s === undefined) {
      s = escapeCsvStr(cablePnByLink.get(linkIndex) ?? '');
      pnCache!.set(linkIndex, s);
    }
    return s;
  };

  let batch: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const base =
      `${r.index},${escapeCsvStr(r.linkName)},${escapeCsvStr(r.fromDeviceId)},${escapeCsvStr(r.fromGroup)},` +
      `${escapeCsvStr(r.fromRole)},${escapeCsvStr(r.fromPool)},${escapeCsvStr(r.fromPoolPort)},` +
      `${escapeCsvStr(r.fromDevicePort)},${escapeCsvStr(r.fromMode)},${escapeCsvStr(r.fromOpticName)},` +
      `${escapeCsvStr(r.toDeviceId)},${escapeCsvStr(r.toGroup)},${escapeCsvStr(r.toRole)},` +
      `${escapeCsvStr(r.toPool)},${escapeCsvStr(r.toPoolPort)},${escapeCsvStr(r.toDevicePort)},` +
      `${escapeCsvStr(r.toMode)},${escapeCsvStr(r.toOpticName)},${formatSpeed(r.speedGbps)},` +
      `${escapeCsvStr(r.cableInstanceId)},${escapeCsvStr(r.cableName)}`;
    batch.push(cablePnByLink ? `${base},${formatPn(r.linkIndex, r.cableName)}` : base);
    if (batch.length === step) {
      chunks.push(`\n${batch.join('\n')}`);
      batch = [];
    }
  }
  if (batch.length > 0) {
    chunks.push(`\n${batch.join('\n')}`);
  }
  return chunks;
}

/** Serialize connections to RFC-4180 CSV; appends a `Cable PN` column when `cablePnByLink` is provided (blank when `cableName` is empty). */
export function connectionsToCsv(
  rows: readonly PortConnection[],
  cablePnByLink?: ReadonlyMap<number, string>,
  maxChars = MAX_SINGLE_CSV_STRING_CHARS,
): string {
  const chunks = connectionsToCsvChunks(rows, cablePnByLink);
  let totalChars = 0;
  for (let i = 0; i < chunks.length; i++) totalChars += chunks[i].length;
  if (totalChars > maxChars) {
    throw new RangeError(
      `Connections CSV (${rows.length.toLocaleString('en-US')} rows) exceeds single-string limit; use connectionsToCsvChunks instead.`,
    );
  }
  return chunks.join('');
}
