import { linkPoolDemands, matchPoolPort, maxPoolNeed, type VGroup, type VirtualTopo } from './virtual';

/** Ports without a lane suffix are laid out in rows of this many, in pool order. */
const FALLBACK_COLS = 64;

/** Every port of a device as a grid: a column per port number (gaps kept), a row per lane (`etp12c`: etp12, c). */
export interface PortLayout {
  cols: string[];
  rows: string[];
  cells: { port: string; col: number; row: number }[];
}

function parseLayoutPort(
  port: string,
  groupIds: ReadonlySet<string> | undefined,
): { prefix: string; n: number; lane: string } | undefined {
  if (groupIds && groupIds.size > 0) {
    const matched = matchPoolPort(port, groupIds);
    if (matched.kind === 'ambiguous') return undefined;
    if (matched.kind === 'group') {
      if (matched.lane === undefined) return undefined;
      return { prefix: matched.prefix, n: matched.n, lane: String.fromCharCode(97 + matched.lane) };
    }
  }
  const m = /^(.*?)(\d+)([a-z]+)$/.exec(port);
  return m ? { prefix: m[1], n: Number(m[2]), lane: m[3] } : undefined;
}

/** Layout of every port a group's pools name (the full cage: every column x lane, listed or not). */
export function portLayout(g: VGroup, portGroupIds?: readonly string[]): PortLayout {
  const ports = [...new Set(Object.values(g.poolNames).flat())];
  const groupIds = portGroupIds && portGroupIds.length > 0 ? new Set(portGroupIds) : undefined;
  const parsed = ports.map((port) => parseLayoutPort(port, groupIds));
  if (ports.length && parsed.every((p): p is { prefix: string; n: number; lane: string } => p !== undefined)) {
    const lanes = [...new Set(parsed.map((m) => m.lane))].sort((a, b) => a.length - b.length || a.localeCompare(b));
    const nums = new Map<string, number[]>();
    for (const m of parsed) {
      const list = nums.get(m.prefix) ?? [];
      list.push(m.n);
      nums.set(m.prefix, list);
    }
    const cols: string[] = [];
    for (const [prefix, ns] of nums) for (let n = Math.min(...ns); n <= Math.max(...ns); n++) cols.push(`${prefix}${n}`);
    return { cols, rows: lanes, cells: cols.flatMap((c, col) => lanes.map((r, row) => ({ port: `${c}${r}`, col, row }))) };
  }
  return {
    cols: Array.from({ length: Math.min(ports.length, FALLBACK_COLS) }, (_, i) => String(i + 1)),
    rows: Array.from({ length: Math.ceil(ports.length / FALLBACK_COLS) }, (_, i) => String(i + 1)),
    cells: ports.map((port, i) => ({ port, col: i % FALLBACK_COLS, row: Math.floor(i / FALLBACK_COLS) })),
  };
}

/** Port use of one device of a group: which link spec takes each port, and how many each pool has used. */
export interface PortUse {
  /** Port -> index of the link spec using it. */
  owner: Map<string, number>;
  /** Pool -> ports used. */
  used: Map<string, number>;
  /** Port -> pool it belongs to. */
  pool: Map<string, string>;
}

/**
 * Ports one device of a group uses: each pool is filled in order, link specs in topo order, each taking the ports
 * one device needs for it (`fromPorts` / `toPorts`).
 */
export function portUse(g: VGroup, v: VirtualTopo): PortUse {
  const byName = new Map(v.groups.map((x) => [x.name, x]));
  const owner = new Map<string, number>(); const used = new Map<string, number>(); const pool = new Map<string, string>();
  for (const [name, ports] of Object.entries(g.poolNames)) {
    for (const port of ports) {
      if (!pool.has(port)) pool.set(port, name);
    }
    const uses = v.links.flatMap((l) => linkPoolDemands(l, byName).filter((d) => d.group === g.name && d.pool === name));
    const cap = Math.min(ports.length, Math.round(maxPoolNeed(g, uses, byName)));
    let at = 0;
    for (const u of uses) {
      for (let k = 0; k < Math.round(u.ports) && at < cap; k++, at++) {
        const p = ports[at];
        if (pool.get(p) === name && !owner.has(p)) owner.set(p, u.linkIndex);
      }
    }
    used.set(name, at);
  }
  return { owner, used, pool };
}
