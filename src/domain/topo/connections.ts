import type { Library } from '../library/library';
import { formatGbps } from '../units';
import { createGroupDeviceIdFormatter } from './devices';
import {
  countSliceConnections,
  emitSliceIntoArrays,
  expandVirtualLinks,
  planLinkInstanceSlices,
  type LinkInstanceSlice,
} from './expand';
import {
  advanceStreamingPackState,
  assignLinkCableInstanceIds,
  buildIndexedComponentsFromSlots,
  buildStreamingPoolTables,
  componentShapeKey,
  orientStreamingLinkCable,
  packIndexedComponentsIntoAssemblies,
  resolveEffectivePoolOptic,
  resolveGroupPortOverlaps,
  resolveLinkCablePrefixes,
  topoHardware,
  type DevicePort,
  type GroupHardware,
  type ReceptacleComponent,
  type StreamingPackState,
} from './hardware';
import { portNumber, type VGroup, type VLink, type VirtualTopo } from './virtual';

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

/** Safe ceiling below V8's `0x1ffffff8` (536,870,888 UTF-16 code units) maximum single-string length. */
export const MAX_SINGLE_CSV_STRING_CHARS = 500_000_000;

/** Default target UTF-8 byte size (`4 MiB`) per streamed CSV chunk. */
export const DEFAULT_STREAM_CSV_CHUNK_BYTES = 4 * 1024 * 1024;

const DEFAULT_CSV_CHUNK_ROWS = 16_384;

const UTF8_ENCODER = new TextEncoder();

export interface TopoConnectionsCsvChunk {
  readonly chunk: Uint8Array;
  readonly writtenRows: number;
  readonly totalRows: number;
}

export interface StreamTopoConnectionsOptions {
  readonly hardware?: ReadonlyMap<string, GroupHardware>;
  readonly deviceIds?: ReadonlyMap<string, readonly string[]>;
  readonly cablePnByLink?: ReadonlyMap<number, string>;
  /** Target chunk byte size (defaults to `4 MiB`). */
  readonly targetChunkBytes?: number;
}

function formatPhysicalPort(poolPort: string, dp: DevicePort | undefined): string {
  if (!dp) return '';
  if (dp.fanout > 1) {
    const parsed = portNumber(poolPort);
    const lane = parsed?.lane !== undefined ? String.fromCharCode(97 + parsed.lane) : '';
    return lane ? `${dp.cage} (lane ${lane})` : dp.cage;
  }
  if ((dp.group.connectorsPerPort ?? 1) > 1) {
    const parsed = portNumber(poolPort);
    if (parsed?.lane !== undefined) return `${dp.cage}.${parsed.lane + 1}`;
  }
  return dp.cage;
}

function needsCsvQuotes(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 44 || c === 34 || c === 10 || c === 13) return true;
  }
  return false;
}

function escapeCsvStr(s: string): string {
  return needsCsvQuotes(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writePositiveIntAscii(buf: Uint8Array, pos: number, value: number): number {
  if (value < 10) {
    buf[pos] = 48 + value;
    return pos + 1;
  }
  // Compute decimal digit count without allocating a string:
  let digits = 1;
  let tmp = value;
  while (tmp >= 10) {
    tmp = Math.floor(tmp / 10);
    digits += 1;
  }
  const end = pos + digits;
  let cur = value;
  for (let p = end - 1; p >= pos; p--) {
    const next = Math.floor(cur / 10);
    buf[p] = 48 + (cur - next * 10);
    cur = next;
  }
  return end;
}

function writePaddedPositiveIntAscii(buf: Uint8Array, pos: number, value: number, padWidth: number): number {
  let digits = 1;
  let tmp = value;
  while (tmp >= 10) {
    tmp = Math.floor(tmp / 10);
    digits += 1;
  }
  const width = digits > padWidth ? digits : padWidth;
  const padCount = width - digits;
  for (let i = 0; i < padCount; i++) {
    buf[pos + i] = 48; // '0'
  }
  let cur = value;
  for (let p = pos + width - 1; p >= pos + padCount; p--) {
    const next = Math.floor(cur / 10);
    buf[p] = 48 + (cur - next * 10);
    cur = next;
  }
  return pos + width;
}

interface PreencodedSlotSide {
  /** Indexed by `0 .. slotCount`, where `slotCount` is the `""` overflow slot. */
  readonly middleBytes: readonly Uint8Array[];
  /**
   * Per-slot speed state:
   * - `> 0`: resolved positive `speedGbps`;
   * - `-1`: unrated/passive (`dp.speedGbps <= 0`) or untyped group (`!group.deviceType`);
   * - `-2`: unresolved port (`!dp`) on a group with `deviceType` set (link speed cannot resolve).
   */
  readonly speeds: Float64Array;
}

function buildPreencodedSlotSide(
  group: VGroup,
  pool: string,
  opticName: string,
  ghw: GroupHardware | undefined,
  collidingSlots: ReadonlySet<number> | undefined,
): PreencodedSlotSide {
  const names = group.poolNames[pool] ?? [];
  const slotCount = names.length;
  const middleBytes: Uint8Array[] = new Array(slotCount + 1);
  const speeds = new Float64Array(slotCount + 1);
  const groupPrefix = `,${escapeCsvStr(group.name)},${escapeCsvStr(group.role)},${escapeCsvStr(pool)},`;
  const opticSuffix = `,${escapeCsvStr(opticName)},`;
  const emptyOpticSuffix = ',,';
  const unresolvedCode = group.deviceType ? -2 : -1;

  for (let s = 0; s < slotCount; s++) {
    const poolPort = names[s] ?? '';
    const colliding = collidingSlots?.has(s) ?? false;
    const dp = !colliding && poolPort ? ghw?.ports.get(poolPort) : undefined;
    const physPort = formatPhysicalPort(poolPort, dp);
    const mode = dp?.mode ?? '';
    const unresolved = colliding || (Boolean(group.deviceType) && !dp);
    const slotOpticSuffix = unresolved ? emptyOpticSuffix : opticSuffix;
    middleBytes[s] = UTF8_ENCODER.encode(
      `${groupPrefix}${escapeCsvStr(poolPort)},${escapeCsvStr(physPort)},${escapeCsvStr(mode)}${slotOpticSuffix}`,
    );
    speeds[s] = colliding ? -2 : dp ? (dp.speedGbps > 0 ? dp.speedGbps : -1) : unresolvedCode;
  }
  // Overflow slot (`slot >= slotCount` -> `poolPort = ""`):
  middleBytes[slotCount] = UTF8_ENCODER.encode(
    `${groupPrefix},,${group.deviceType ? emptyOpticSuffix : opticSuffix}`,
  );
  speeds[slotCount] = unresolvedCode;

  return { middleBytes, speeds };
}

interface SliceDisjointAnalysis {
  readonly disjoint: boolean;
  readonly isomorphic: boolean;
}

function analyzeSlicesDisjointAndIsomorphic(
  fromGroup: VGroup,
  toGroup: VGroup,
  link: VLink,
  slices: readonly LinkInstanceSlice[],
  cursorA: Int32Array,
  cursorB: Int32Array,
): SliceDisjointAnalysis {
  if (slices.length === 0) return { disjoint: true, isomorphic: false };
  if (slices.length === 1) return { disjoint: true, isomorphic: false };

  const sameGroup = fromGroup.name === toGroup.name;
  const samePool = sameGroup && link.from.ports === link.to.ports;
  const seenFrom = new Uint8Array(Math.max(1, fromGroup.count));
  const seenTo = new Uint8Array(Math.max(1, toGroup.count));
  const seenEither = samePool ? new Uint8Array(Math.max(1, fromGroup.count)) : undefined;

  for (let s = 0; s < slices.length; s++) {
    const { fromDevs, toDevs } = slices[s];
    for (let i = 0; i < fromDevs.length; i++) {
      const m = fromDevs[i];
      if (seenFrom[m]) return { disjoint: false, isomorphic: false };
      seenFrom[m] = 1;
      if (seenEither) seenEither[m] = 1;
    }
    for (let j = 0; j < toDevs.length; j++) {
      const m = toDevs[j];
      if (seenTo[m]) return { disjoint: false, isomorphic: false };
      seenTo[m] = 1;
    }
  }

  // If `sameGroup && samePool`, ensure no member appears as `from` in one slice and `to` in a DIFFERENT slice:
  if (samePool) {
    const ownerSlice = new Int32Array(Math.max(1, fromGroup.count)).fill(-1);
    for (let s = 0; s < slices.length; s++) {
      const { fromDevs, toDevs } = slices[s];
      for (let i = 0; i < fromDevs.length; i++) {
        const m = fromDevs[i];
        if (ownerSlice[m] !== -1 && ownerSlice[m] !== s) return { disjoint: false, isomorphic: false };
        ownerSlice[m] = s;
      }
      for (let j = 0; j < toDevs.length; j++) {
        const m = toDevs[j];
        if (ownerSlice[m] !== -1 && ownerSlice[m] !== s) return { disjoint: false, isomorphic: false };
        ownerSlice[m] = s;
      }
    }
  }

  // Check isomorphism across slices:
  const s0 = slices[0];
  if (sameGroup && !s0.sameInstance) return { disjoint: true, isomorphic: false };
  const sFrom = s0.fromDevs.length;
  const sTo = s0.toDevs.length;
  if (sFrom === 0 || sTo === 0) return { disjoint: true, isomorphic: false };

  const baseCurA = cursorA[s0.fromDevs[0]];
  const baseCurB = cursorB[s0.toDevs[0]];

  for (let s = 0; s < slices.length; s++) {
    const sl = slices[s];
    if (sl.fromDevs.length !== sFrom || sl.toDevs.length !== sTo || sl.sameInstance !== s0.sameInstance) {
      return { disjoint: true, isomorphic: false };
    }
    for (let i = 0; i < sFrom; i++) {
      const fm = sl.fromDevs[i];
      if (cursorA[fm] !== baseCurA) return { disjoint: true, isomorphic: false };
      if (sl.sameInstance && i > 0 && fm <= sl.fromDevs[i - 1]) return { disjoint: true, isomorphic: false };
    }
    for (let j = 0; j < sTo; j++) {
      const tm = sl.toDevs[j];
      if (cursorB[tm] !== baseCurB) return { disjoint: true, isomorphic: false };
    }
  }

  const namesALen = (fromGroup.poolNames[link.from.ports] ?? []).length;
  const namesBLen = (toGroup.poolNames[link.to.ports] ?? []).length;
  // Estimate max slot consumed per member on slice 0 to ensure no slice hits pool overflow (`""`):
  const perPair = link.perPair;
  let maxDeltaA: number;
  let maxDeltaB: number;
  if (sameGroup && s0.sameInstance) {
    const ends = link.pattern === 'mesh' ? (sFrom - 1) * perPair : (sTo > 1 ? perPair : 0);
    maxDeltaA = samePool ? 2 * ends : ends;
    maxDeltaB = samePool ? 2 * ends : ends;
  } else if (link.pattern === 'mesh') {
    maxDeltaA = sTo * perPair;
    maxDeltaB = sFrom * perPair;
  } else {
    maxDeltaA = perPair;
    const q = Math.floor(sFrom / sTo);
    const rem = sFrom % sTo;
    maxDeltaB = (q + (rem > 0 ? 1 : 0)) * perPair;
  }
  if (baseCurA + maxDeltaA > namesALen || baseCurB + maxDeltaB > namesBLen) {
    return { disjoint: true, isomorphic: false };
  }

  return { disjoint: true, isomorphic: true };
}

function emitIsomorphicTemplateSlice(
  link: VLink,
  slice0: LinkInstanceSlice,
  cursorA: Int32Array,
  cursorB: Int32Array,
  localFromIdx: Int32Array,
  fromSlots: Int32Array,
  localToIdx: Int32Array,
  toSlots: Int32Array,
): number {
  const { fromDevs, toDevs, sameInstance } = slice0;
  const perPair = link.perPair;
  let w = 0;

  const emitLocal = (li: number, lj: number): void => {
    const fm = fromDevs[li];
    const tm = toDevs[lj];
    for (let k = 0; k < perPair; k++) {
      localFromIdx[w] = li;
      fromSlots[w] = cursorA[fm]++;
      localToIdx[w] = lj;
      toSlots[w] = cursorB[tm]++;
      w++;
    }
  };

  if (link.pattern === 'mesh') {
    for (let i = 0; i < fromDevs.length; i++) {
      for (let j = 0; j < toDevs.length; j++) {
        if (sameInstance && j <= i) continue;
        emitLocal(i, j);
      }
    }
    return w;
  }

  if (sameInstance) {
    if (toDevs.length > 1) {
      for (let i = 0; i < fromDevs.length; i++) {
        emitLocal(i, (i + 1) % toDevs.length);
      }
    }
    return w;
  }

  for (let i = 0; i < fromDevs.length; i++) {
    emitLocal(i, i % toDevs.length);
  }
  return w;
}

/**
 * Stream all concrete point-to-point port connections as UTF-8 RFC-4180 CSV `Uint8Array` chunks (`~4 MiB` each)
 * without materializing full `RawPortPair[]`, `PortConnection[]`, `Cable ID` `string[]`, or a single V8 string.
 * Output bytes are 100% identical to `connectionsToCsv(expandTopoConnections(lib, virtual, hardware, deviceIds), cablePnByLink)`.
 */
export function* streamTopoConnectionsCsv(
  lib: Library,
  virtual: VirtualTopo,
  options: StreamTopoConnectionsOptions = {},
): Generator<TopoConnectionsCsvChunk, void, void> {
  const hardware = options.hardware ?? topoHardware(lib, virtual);
  const deviceIds = options.deviceIds;
  const cablePnByLink = options.cablePnByLink;
  const targetChunkBytes = Math.max(4096, Math.trunc(options.targetChunkBytes ?? DEFAULT_STREAM_CSV_CHUNK_BYTES));

  const groupByName = new Map(virtual.groups.map((g) => [g.name, g]));
  const prefixes = resolveLinkCablePrefixes(virtual.links);

  // Pre-plan slices & count exact total connection rows across the topology in O(#slices):
  const plannedSlicesByLink: LinkInstanceSlice[][] = new Array(virtual.links.length);
  const linkRowCounts = new Float64Array(virtual.links.length);
  let totalRows = 0;
  for (let lPos = 0; lPos < virtual.links.length; lPos++) {
    const link = virtual.links[lPos];
    const slices = planLinkInstanceSlices(groupByName, link);
    plannedSlicesByLink[lPos] = slices;
    const sameGroup = link.from.group === link.to.group;
    let count = 0;
    for (let s = 0; s < slices.length; s++) {
      count += countSliceConnections(link, sameGroup, slices[s]);
    }
    linkRowCounts[lPos] = count;
    totalRows += count;
  }

  const headerText = cablePnByLink
    ? `${CONNECTION_CSV_HEADERS.join(',')},Cable PN`
    : CONNECTION_CSV_HEADERS.join(',');
  const headerBytes = UTF8_ENCODER.encode(headerText);

  if (totalRows === 0) {
    yield { chunk: headerBytes, writtenRows: 0, totalRows: 0 };
    return;
  }

  // Lazy per-group device ID formatters and per-(group, pool) `Int32Array` port cursors:
  const idFormatters = new Map<string, (memberIdx: number) => string>();
  const getIdFormatter = (g: VGroup): ((memberIdx: number) => string) => {
    let fn = idFormatters.get(g.name);
    if (!fn) {
      const customList = deviceIds?.get(g.name);
      if (customList) {
        fn = (m: number) => customList[m] || `${g.name}-${m + 1}`;
      } else {
        fn = createGroupDeviceIdFormatter(g, virtual);
      }
      idFormatters.set(g.name, fn);
    }
    return fn;
  };

  const poolCursors = new Map<string, Int32Array>();
  const getPoolCursor = (g: VGroup, pool: string): Int32Array => {
    const key = `${g.name}\u0000${pool}`;
    let cur = poolCursors.get(key);
    if (!cur) {
      cur = new Int32Array(Math.max(0, g.count));
      poolCursors.set(key, cur);
    }
    return cur;
  };

  const speedBytesCache = new Map<number, Uint8Array>();
  const emptySpeedComma = UTF8_ENCODER.encode(',');
  const getSpeedCommaBytes = (sA: number, sB: number): Uint8Array => {
    if (sA === -2 || sB === -2) return emptySpeedComma;
    let gbps: number;
    if (sA > 0 && sB > 0) {
      if (sA !== sB) return emptySpeedComma;
      gbps = sA;
    } else if (sA > 0) {
      gbps = sA;
    } else if (sB > 0) {
      gbps = sB;
    } else {
      return emptySpeedComma;
    }
    let b = speedBytesCache.get(gbps);
    if (!b) {
      b = UTF8_ENCODER.encode(`${escapeCsvStr(formatGbps(gbps))},`);
      speedBytesCache.set(gbps, b);
    }
    return b;
  };

  let buf = new Uint8Array(Math.max(targetChunkBytes, headerBytes.length + 1024));
  buf.set(headerBytes, 0);
  let pos = headerBytes.length;
  let writtenRows = 0;

  for (let lPos = 0; lPos < virtual.links.length; lPos++) {
    const linkRows = linkRowCounts[lPos];
    if (linkRows <= 0) continue;

    const link = virtual.links[lPos];
    const fromGroup = groupByName.get(link.from.group);
    const toGroup = groupByName.get(link.to.group);
    if (!fromGroup || !toGroup) continue;

    const slices = plannedSlicesByLink[lPos];
    const sameGroup = fromGroup.name === toGroup.name;
    const samePool = sameGroup && link.from.ports === link.to.ports;
    const cursorA = getPoolCursor(fromGroup, link.from.ports);
    const cursorB = getPoolCursor(toGroup, link.to.ports);

    const fromHw = hardware.get(fromGroup.name);
    const toHw = hardware.get(toGroup.name);
    const validFromOptic = resolveEffectivePoolOptic(lib, fromGroup, link.from.ports, fromHw);
    const fromOpticName = validFromOptic ? validFromOptic.name : '';
    const validToOptic = resolveEffectivePoolOptic(lib, toGroup, link.to.ports, toHw);
    const toOpticName = validToOptic ? validToOptic.name : '';

    const fromCollidingSlots = resolveGroupPortOverlaps(lib, fromGroup, fromHw).collidingSlotsByPool.get(
      link.from.ports,
    );
    const toCollidingSlots = resolveGroupPortOverlaps(lib, toGroup, toHw).collidingSlotsByPool.get(
      link.to.ports,
    );
    const sideA = buildPreencodedSlotSide(fromGroup, link.from.ports, fromOpticName, fromHw, fromCollidingSlots);
    const sideB = buildPreencodedSlotSide(toGroup, link.to.ports, toOpticName, toHw, toCollidingSlots);
    const slotOverflowA = sideA.middleBytes.length - 1;
    const slotOverflowB = sideB.middleBytes.length - 1;

    const linkColBytes = UTF8_ENCODER.encode(`,${escapeCsvStr(link.name)},`);
    const prefix = prefixes[lPos] ?? (link.name.trim() || `link-${link.index + 1}`);
    const prefixQuoted = needsCsvQuotes(prefix);
    const prefixDashBytes = UTF8_ENCODER.encode(
      prefixQuoted ? `${prefix.replace(/"/g, '""')}-` : `${prefix}-`,
    );

    const rawCableId = link.cable ?? '';
    const media = rawCableId ? lib.cableMedia.get(rawCableId) : undefined;
    const fromIdFmt = getIdFormatter(fromGroup);
    const toIdFmt = getIdFormatter(toGroup);

    const makeTailBytes = (validCable: boolean): Uint8Array => {
      const cableName = validCable && media ? media.name : '';
      const escapedCableName = escapeCsvStr(cableName);
      if (!cablePnByLink) {
        return UTF8_ENCODER.encode(`,${escapedCableName}`);
      }
      const pn = cableName ? escapeCsvStr(cablePnByLink.get(link.index) ?? '') : '';
      return UTF8_ENCODER.encode(`,${escapedCableName},${pn}`);
    };

    const writeRowToBuf = (
      fromDevBytes: Uint8Array,
      rawFromSlot: number,
      toDevBytes: Uint8Array,
      rawToSlot: number,
      validCable: boolean,
      subOneK: number,
      assemblySeq: number,
      padWidth: number,
      tailBytes: Uint8Array,
    ): TopoConnectionsCsvChunk | undefined => {
      const sA = rawFromSlot < slotOverflowA ? rawFromSlot : slotOverflowA;
      const sB = rawToSlot < slotOverflowB ? rawToSlot : slotOverflowB;
      const midA = sideA.middleBytes[sA];
      const midB = sideB.middleBytes[sB];
      const speedComma = getSpeedCommaBytes(sideA.speeds[sA], sideB.speeds[sB]);

      const digitsEst = padWidth > 12 ? padWidth : 12;
      const cableIdMaxBytes = !validCable
        ? 0
        : subOneK > 1
          ? subOneK * (prefixDashBytes.length + digitsEst + 2) + 2
          : prefixDashBytes.length + digitsEst + 2;
      const needed =
        1 +
        16 +
        linkColBytes.length +
        fromDevBytes.length +
        midA.length +
        toDevBytes.length +
        midB.length +
        speedComma.length +
        cableIdMaxBytes +
        tailBytes.length;

      let flushed: TopoConnectionsCsvChunk | undefined;
      if (pos > 0 && pos + needed > buf.length) {
        flushed = { chunk: buf.subarray(0, pos), writtenRows, totalRows };
        buf = new Uint8Array(Math.max(targetChunkBytes, needed));
        pos = 0;
      } else if (pos === 0 && needed > buf.length) {
        buf = new Uint8Array(needed);
      }

      writtenRows += 1;
      buf[pos++] = 10; // '\n'
      pos = writePositiveIntAscii(buf, pos, writtenRows);
      buf.set(linkColBytes, pos);
      pos += linkColBytes.length;
      buf.set(fromDevBytes, pos);
      pos += fromDevBytes.length;
      buf.set(midA, pos);
      pos += midA.length;
      buf.set(toDevBytes, pos);
      pos += toDevBytes.length;
      buf.set(midB, pos);
      pos += midB.length;
      buf.set(speedComma, pos);
      pos += speedComma.length;

      if (validCable) {
        if (prefixQuoted) buf[pos++] = 34; // '"'
        if (subOneK > 1) {
          for (let m = 0; m < subOneK; m++) {
            if (m > 0) {
              buf[pos++] = 59; // ';'
              buf[pos++] = 32; // ' '
            }
            buf.set(prefixDashBytes, pos);
            pos += prefixDashBytes.length;
            pos = writePaddedPositiveIntAscii(buf, pos, assemblySeq + m + 1, padWidth);
          }
        } else {
          buf.set(prefixDashBytes, pos);
          pos += prefixDashBytes.length;
          pos = writePaddedPositiveIntAscii(buf, pos, assemblySeq, padWidth);
        }
        if (prefixQuoted) buf[pos++] = 34; // '"'
      }

      buf.set(tailBytes, pos);
      pos += tailBytes.length;
      return flushed;
    };

    const analysis = analyzeSlicesDisjointAndIsomorphic(fromGroup, toGroup, link, slices, cursorA, cursorB);

    // PATH A: Isomorphic vertex-disjoint slices (computes slice-0 receptacle template once; O(single_slice) memory).
    if (analysis.isomorphic) {
      const slice0 = slices[0];
      const sFrom = slice0.fromDevs.length;
      const sTo = slice0.toDevs.length;
      const sliceEdges = countSliceConnections(link, sameGroup, slice0);
      const baseCurA = cursorA[slice0.fromDevs[0]];
      const baseCurB = cursorB[slice0.toDevs[0]];

      const localFromIdx = new Int32Array(sliceEdges);
      const fromSlots = new Int32Array(sliceEdges);
      const localToIdx = new Int32Array(sliceEdges);
      const toSlots = new Int32Array(sliceEdges);
      emitIsomorphicTemplateSlice(link, slice0, cursorA, cursorB, localFromIdx, fromSlots, localToIdx, toSlots);

      // Record per-local-device slot deltas from slice 0 so slices 1..S-1 advance cursors identically:
      const deltaFrom = new Int32Array(sFrom);
      for (let i = 0; i < sFrom; i++) deltaFrom[i] = cursorA[slice0.fromDevs[i]] - baseCurA;
      const deltaTo = new Int32Array(sTo);
      for (let j = 0; j < sTo; j++) deltaTo[j] = cursorB[slice0.toDevs[j]] - baseCurB;
      for (let s = 1; s < slices.length; s++) {
        const sl = slices[s];
        for (let i = 0; i < sFrom; i++) cursorA[sl.fromDevs[i]] += deltaFrom[i];
        if (!(sameGroup && samePool && slice0.sameInstance)) {
          for (let j = 0; j < sTo; j++) cursorB[sl.toDevs[j]] += deltaTo[j];
        }
      }

      let validCable = false;
      let maxU = 1;
      let maxV = 1;
      let perCable = 1;
      let subOneK = 1;
      let padWidth = 2;
      let templateIndexed: ReturnType<typeof buildIndexedComponentsFromSlots> | undefined;

      if (media && sliceEdges > 0) {
        const { tableA, tableB } = buildStreamingPoolTables(lib, fromGroup, toGroup, link, media, hardware);
        templateIndexed = buildIndexedComponentsFromSlots(
          sliceEdges,
          localFromIdx,
          fromSlots,
          localToIdx,
          toSlots,
          sFrom,
          sTo,
          tableA,
          tableB,
        );
        const oriented = orientStreamingLinkCable(
          lib,
          virtual,
          fromGroup,
          toGroup,
          link,
          media,
          hardware,
          slices.length * templateIndexed.usedFromReceptacles,
          slices.length * templateIndexed.usedToReceptacles,
          templateIndexed.components,
        );
        validCable = oriented.valid;
        maxU = oriented.maxU;
        maxV = oriented.maxV;
        perCable = oriented.perCable;

        if (validCable) {
          if (perCable < 1) {
            subOneK = Math.max(1, Math.round(1 / perCable));
            const totalQty = linkRows * subOneK;
            padWidth = Math.max(2, String(totalQty).length);
          } else {
            const drySt: StreamingPackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
            const comps = templateIndexed.components;
            for (let s = 0; s < slices.length; s++) {
              for (let c = 0; c < comps.length; c++) {
                const comp = comps[c];
                advanceStreamingPackState(
                  drySt,
                  comp.uPhys ?? comp.uSize,
                  comp.vPhys ?? comp.vSize,
                  comp.links ?? 1,
                  maxU,
                  maxV,
                  perCable,
                );
              }
            }
            padWidth = Math.max(2, String(drySt.assemblies).length);
          }
        }
      }

      const tailBytes = makeTailBytes(validCable);
      const sliceEdgeAssembly = validCable && perCable >= 1 ? new Int32Array(sliceEdges) : undefined;
      const liveSt: StreamingPackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
      let subOneSeq = 0;
      const fromDevBytesSlice: Uint8Array[] = new Array(sFrom);
      const toDevBytesSlice: Uint8Array[] = new Array(sTo);

      for (let s = 0; s < slices.length; s++) {
        const sl = slices[s];
        for (let i = 0; i < sFrom; i++) {
          fromDevBytesSlice[i] = UTF8_ENCODER.encode(escapeCsvStr(fromIdFmt(sl.fromDevs[i])));
        }
        if (sl.sameInstance && fromIdFmt === toIdFmt) {
          for (let j = 0; j < sTo; j++) toDevBytesSlice[j] = fromDevBytesSlice[j];
        } else {
          for (let j = 0; j < sTo; j++) {
            toDevBytesSlice[j] = UTF8_ENCODER.encode(escapeCsvStr(toIdFmt(sl.toDevs[j])));
          }
        }

        if (validCable && perCable >= 1 && templateIndexed && sliceEdgeAssembly) {
          packIndexedComponentsIntoAssemblies(templateIndexed, liveSt, maxU, maxV, perCable, sliceEdgeAssembly);
        }

        for (let e = 0; e < sliceEdges; e++) {
          const seqArg = !validCable
            ? 0
            : perCable < 1
              ? subOneSeq
              : sliceEdgeAssembly![e];
          if (validCable && perCable < 1) subOneSeq += subOneK;
          const flushed = writeRowToBuf(
            fromDevBytesSlice[localFromIdx[e]],
            fromSlots[e],
            toDevBytesSlice[localToIdx[e]],
            toSlots[e],
            validCable,
            validCable && perCable < 1 ? subOneK : 1,
            seqArg,
            padWidth,
            tailBytes,
          );
          if (flushed) yield flushed;
        }
      }
      continue;
    }

    // PATH B: General vertex-disjoint slices (2-pass streaming over slices; O(max_slice_edges) memory).
    if (analysis.disjoint && media) {
      const savedCurA = new Int32Array(cursorA);
      const savedCurB = cursorB === cursorA ? savedCurA : new Int32Array(cursorB);
      const { tableA, tableB } = buildStreamingPoolTables(lib, fromGroup, toGroup, link, media, hardware);

      let maxSliceEdges = 0;
      for (let s = 0; s < slices.length; s++) {
        const cnt = countSliceConnections(link, sameGroup, slices[s]);
        if (cnt > maxSliceEdges) maxSliceEdges = cnt;
      }

      const scratchFromM = new Int32Array(maxSliceEdges);
      const scratchFromS = new Int32Array(maxSliceEdges);
      const scratchToM = new Int32Array(maxSliceEdges);
      const scratchToS = new Int32Array(maxSliceEdges);
      const dryRr = new Map<Int32Array, number>();

      let totalUsedFrom = 0;
      let totalUsedTo = 0;
      const shapeMap = new Map<string, ReceptacleComponent>();
      const compTriples: number[] = []; // flat [uPhys, vPhys, links, ...]

      for (let s = 0; s < slices.length; s++) {
        const cnt = emitSliceIntoArrays(
          link,
          sameGroup,
          slices[s],
          cursorA,
          cursorB,
          dryRr,
          scratchFromM,
          scratchFromS,
          scratchToM,
          scratchToS,
          0,
        );
        if (cnt === 0) continue;
        const idx = buildIndexedComponentsFromSlots(
          cnt,
          scratchFromM,
          scratchFromS,
          scratchToM,
          scratchToS,
          fromGroup.count,
          toGroup.count,
          tableA,
          tableB,
        );
        totalUsedFrom += idx.usedFromReceptacles;
        totalUsedTo += idx.usedToReceptacles;
        for (let c = 0; c < idx.components.length; c++) {
          const comp = idx.components[c];
          compTriples.push(comp.uPhys ?? comp.uSize, comp.vPhys ?? comp.vSize, comp.links ?? 1);
          const shapeKey = componentShapeKey(comp);
          if (!shapeMap.has(shapeKey)) shapeMap.set(shapeKey, comp);
        }
      }

      const oriented = orientStreamingLinkCable(
        lib,
        virtual,
        fromGroup,
        toGroup,
        link,
        media,
        hardware,
        totalUsedFrom,
        totalUsedTo,
        [...shapeMap.values()],
      );
      const validCable = oriented.valid;
      const { maxU, maxV, perCable } = oriented;
      let subOneK = 1;
      let padWidth = 2;
      if (validCable) {
        if (perCable < 1) {
          subOneK = Math.max(1, Math.round(1 / perCable));
          padWidth = Math.max(2, String(linkRows * subOneK).length);
        } else {
          const drySt: StreamingPackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
          for (let t = 0; t < compTriples.length; t += 3) {
            advanceStreamingPackState(drySt, compTriples[t], compTriples[t + 1], compTriples[t + 2], maxU, maxV, perCable);
          }
          padWidth = Math.max(2, String(drySt.assemblies).length);
        }
      }

      // Restore pool cursors and stream slices in Pass 2:
      cursorA.set(savedCurA);
      if (cursorB !== cursorA) cursorB.set(savedCurB);
      const liveRr = new Map<Int32Array, number>();
      const liveSt: StreamingPackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
      const sliceEdgeAssembly = validCable && perCable >= 1 ? new Int32Array(maxSliceEdges) : undefined;
      const tailBytes = makeTailBytes(validCable);
      let subOneSeq = 0;
      const devCacheA = new Map<number, Uint8Array>();
      const devCacheB = fromGroup === toGroup ? devCacheA : new Map<number, Uint8Array>();
      const getDevBytesA = (m: number): Uint8Array => {
        let b = devCacheA.get(m);
        if (!b) {
          if (devCacheA.size >= 8192) devCacheA.clear();
          b = UTF8_ENCODER.encode(escapeCsvStr(fromIdFmt(m)));
          devCacheA.set(m, b);
        }
        return b;
      };
      const getDevBytesB = (m: number): Uint8Array => {
        let b = devCacheB.get(m);
        if (!b) {
          if (devCacheB.size >= 8192) devCacheB.clear();
          b = UTF8_ENCODER.encode(escapeCsvStr(toIdFmt(m)));
          devCacheB.set(m, b);
        }
        return b;
      };

      for (let s = 0; s < slices.length; s++) {
        const cnt = emitSliceIntoArrays(
          link,
          sameGroup,
          slices[s],
          cursorA,
          cursorB,
          liveRr,
          scratchFromM,
          scratchFromS,
          scratchToM,
          scratchToS,
          0,
        );
        if (cnt === 0) continue;
        if (validCable && perCable >= 1 && sliceEdgeAssembly) {
          const idx = buildIndexedComponentsFromSlots(
            cnt,
            scratchFromM,
            scratchFromS,
            scratchToM,
            scratchToS,
            fromGroup.count,
            toGroup.count,
            tableA,
            tableB,
          );
          packIndexedComponentsIntoAssemblies(idx, liveSt, maxU, maxV, perCable, sliceEdgeAssembly);
        }
        for (let e = 0; e < cnt; e++) {
          const seqArg = !validCable ? 0 : perCable < 1 ? subOneSeq : sliceEdgeAssembly![e];
          if (validCable && perCable < 1) subOneSeq += subOneK;
          const flushed = writeRowToBuf(
            getDevBytesA(scratchFromM[e]),
            scratchFromS[e],
            getDevBytesB(scratchToM[e]),
            scratchToS[e],
            validCable,
            validCable && perCable < 1 ? subOneK : 1,
            seqArg,
            padWidth,
            tailBytes,
          );
          if (flushed) yield flushed;
        }
      }
      continue;
    }

    // PATH B-nocable: Disjoint slices with no `media` configured (single pass, O(max_slice_edges) memory):
    if (analysis.disjoint && !media) {
      let maxSliceEdges = 0;
      for (let s = 0; s < slices.length; s++) {
        const cnt = countSliceConnections(link, sameGroup, slices[s]);
        if (cnt > maxSliceEdges) maxSliceEdges = cnt;
      }
      const scratchFromM = new Int32Array(maxSliceEdges);
      const scratchFromS = new Int32Array(maxSliceEdges);
      const scratchToM = new Int32Array(maxSliceEdges);
      const scratchToS = new Int32Array(maxSliceEdges);
      const liveRr = new Map<Int32Array, number>();
      const tailBytes = makeTailBytes(false);
      const devCacheA = new Map<number, Uint8Array>();
      const devCacheB = fromGroup === toGroup ? devCacheA : new Map<number, Uint8Array>();
      const getDevBytesA = (m: number): Uint8Array => {
        let b = devCacheA.get(m);
        if (!b) {
          if (devCacheA.size >= 8192) devCacheA.clear();
          b = UTF8_ENCODER.encode(escapeCsvStr(fromIdFmt(m)));
          devCacheA.set(m, b);
        }
        return b;
      };
      const getDevBytesB = (m: number): Uint8Array => {
        let b = devCacheB.get(m);
        if (!b) {
          if (devCacheB.size >= 8192) devCacheB.clear();
          b = UTF8_ENCODER.encode(escapeCsvStr(toIdFmt(m)));
          devCacheB.set(m, b);
        }
        return b;
      };

      for (let s = 0; s < slices.length; s++) {
        const cnt = emitSliceIntoArrays(
          link,
          sameGroup,
          slices[s],
          cursorA,
          cursorB,
          liveRr,
          scratchFromM,
          scratchFromS,
          scratchToM,
          scratchToS,
          0,
        );
        for (let e = 0; e < cnt; e++) {
          const flushed = writeRowToBuf(
            getDevBytesA(scratchFromM[e]),
            scratchFromS[e],
            getDevBytesB(scratchToM[e]),
            scratchToS[e],
            false,
            1,
            0,
            2,
            tailBytes,
          );
          if (flushed) yield flushed;
        }
      }
      continue;
    }

    // PATH C: Shared-member slices fallback (e.g. `map` fan-out / `from.key && !to.key`): flat `Int32Array`s, zero object/string arrays!
    const fromMembers = new Int32Array(linkRows);
    const fromSlots = new Int32Array(linkRows);
    const toMembers = new Int32Array(linkRows);
    const toSlots = new Int32Array(linkRows);
    const rrCursor = new Map<Int32Array, number>();
    let w = 0;
    for (let s = 0; s < slices.length; s++) {
      w = emitSliceIntoArrays(
        link,
        sameGroup,
        slices[s],
        cursorA,
        cursorB,
        rrCursor,
        fromMembers,
        fromSlots,
        toMembers,
        toSlots,
        w,
      );
    }

    let validCable = false;
    let perCable = 1;
    let subOneK = 1;
    let padWidth = 2;
    let edgeAssembly: Int32Array | undefined;

    if (media && w > 0) {
      const { tableA, tableB } = buildStreamingPoolTables(lib, fromGroup, toGroup, link, media, hardware);
      const indexed = buildIndexedComponentsFromSlots(
        w,
        fromMembers,
        fromSlots,
        toMembers,
        toSlots,
        fromGroup.count,
        toGroup.count,
        tableA,
        tableB,
      );
      const oriented = orientStreamingLinkCable(
        lib,
        virtual,
        fromGroup,
        toGroup,
        link,
        media,
        hardware,
        indexed.usedFromReceptacles,
        indexed.usedToReceptacles,
        indexed.components,
      );
      validCable = oriented.valid;
      perCable = oriented.perCable;
      if (validCable) {
        if (perCable < 1) {
          subOneK = Math.max(1, Math.round(1 / perCable));
          padWidth = Math.max(2, String(w * subOneK).length);
        } else {
          edgeAssembly = new Int32Array(w);
          const st: StreamingPackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
          packIndexedComponentsIntoAssemblies(indexed, st, oriented.maxU, oriented.maxV, perCable, edgeAssembly);
          padWidth = Math.max(2, String(st.assemblies).length);
        }
      }
    }

    const tailBytes = makeTailBytes(validCable);
    let subOneSeq = 0;
    const devCacheA = new Map<number, Uint8Array>();
    const devCacheB = fromGroup === toGroup ? devCacheA : new Map<number, Uint8Array>();
    const getDevBytesA = (m: number): Uint8Array => {
      let b = devCacheA.get(m);
      if (!b) {
        if (devCacheA.size >= 8192) devCacheA.clear();
        b = UTF8_ENCODER.encode(escapeCsvStr(fromIdFmt(m)));
        devCacheA.set(m, b);
      }
      return b;
    };
    const getDevBytesB = (m: number): Uint8Array => {
      let b = devCacheB.get(m);
      if (!b) {
        if (devCacheB.size >= 8192) devCacheB.clear();
        b = UTF8_ENCODER.encode(escapeCsvStr(toIdFmt(m)));
        devCacheB.set(m, b);
      }
      return b;
    };

    for (let e = 0; e < w; e++) {
      const seqArg = !validCable ? 0 : perCable < 1 ? subOneSeq : edgeAssembly![e];
      if (validCable && perCable < 1) subOneSeq += subOneK;
      const flushed = writeRowToBuf(
        getDevBytesA(fromMembers[e]),
        fromSlots[e],
        getDevBytesB(toMembers[e]),
        toSlots[e],
        validCable,
        validCable && perCable < 1 ? subOneK : 1,
        seqArg,
        padWidth,
        tailBytes,
      );
      if (flushed) yield flushed;
    }
  }

  if (pos > 0) {
    yield { chunk: buf.subarray(0, pos), writtenRows, totalRows };
  }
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

  const poolCursors = new Map<string, Int32Array>();
  const getPoolCursor = (g: VGroup, pool: string): Int32Array => {
    const key = `${g.name}\u0000${pool}`;
    let cur = poolCursors.get(key);
    if (!cur) {
      cur = new Int32Array(Math.max(0, g.count));
      poolCursors.set(key, cur);
    }
    return cur;
  };

  const connections: PortConnection[] = [];

  for (let lPos = 0; lPos < virtual.links.length; lPos++) {
    const link = virtual.links[lPos];
    const fromGroup = groupByName.get(link.from.group);
    const toGroup = groupByName.get(link.to.group);
    if (!fromGroup || !toGroup || link.perPair <= 0) continue;

    const pairs = expandedByLink.get(link) ?? [];
    if (!pairs.length) continue;

    const cursorA = getPoolCursor(fromGroup, link.from.ports);
    const cursorB = getPoolCursor(toGroup, link.to.ports);
    const fromHw = hardware.get(fromGroup.name);
    const toHw = hardware.get(toGroup.name);
    const fromCollidingSlots = resolveGroupPortOverlaps(lib, fromGroup, fromHw).collidingSlotsByPool.get(
      link.from.ports,
    );
    const toCollidingSlots = resolveGroupPortOverlaps(lib, toGroup, toHw).collidingSlotsByPool.get(
      link.to.ports,
    );
    const validFromOptic = resolveEffectivePoolOptic(lib, fromGroup, link.from.ports, fromHw);
    const validToOptic = resolveEffectivePoolOptic(lib, toGroup, link.to.ports, toHw);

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
      const rawFromSlot = cursorA[pair.fromMemberIdx]++;
      const rawToSlot = cursorB[pair.toMemberIdx]++;
      const fromColliding = fromCollidingSlots?.has(rawFromSlot) ?? false;
      const toColliding = toCollidingSlots?.has(rawToSlot) ?? false;
      const fromDp = !fromColliding && pair.fromPoolPort ? fromHw?.ports.get(pair.fromPoolPort) : undefined;
      const toDp = !toColliding && pair.toPoolPort ? toHw?.ports.get(pair.toPoolPort) : undefined;
      const fromUnresolved = fromColliding || (Boolean(fromGroup.deviceType) && !fromDp);
      const toUnresolved = toColliding || (Boolean(toGroup.deviceType) && !toDp);
      const rowFromOptic = fromUnresolved ? undefined : validFromOptic;
      const rowToOptic = toUnresolved ? undefined : validToOptic;
      const fromSpeed = fromDp && fromDp.speedGbps > 0 ? fromDp.speedGbps : undefined;
      const toSpeed = toDp && toDp.speedGbps > 0 ? toDp.speedGbps : undefined;
      const speedGbps =
        fromUnresolved || toUnresolved
          ? undefined
          : fromSpeed !== undefined && toSpeed !== undefined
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
        fromOpticId: rowFromOptic ? rowFromOptic.id : '',
        fromOpticName: rowFromOptic ? rowFromOptic.name : '',
        toDeviceId: deviceIdOf(toGroup, pair.toMemberIdx),
        toGroup: toGroup.name,
        toRole: toGroup.role,
        toPool: link.to.ports,
        toPoolPort: pair.toPoolPort,
        toDevicePort: formatPhysicalPort(pair.toPoolPort, toDp),
        toMode: toDp?.mode ?? '',
        toOpticId: rowToOptic ? rowToOptic.id : '',
        toOpticName: rowToOptic ? rowToOptic.name : '',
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
      `Connections CSV (${rows.length.toLocaleString('en-US')} rows) exceeds single-string limit; use streamTopoConnectionsCsv instead.`,
    );
  }
  return chunks.join('');
}
