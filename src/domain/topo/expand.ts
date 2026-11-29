import { keyVars, type VEnd, type VGroup, type VLink, type VirtualTopo } from './virtual';

/** One concrete member-to-member port pair expanded from a virtual topology link spec. */
export interface RawPortPair {
  readonly fromMemberIdx: number;
  readonly fromPoolPort: string;
  readonly toMemberIdx: number;
  readonly toPoolPort: string;
}

interface GroupMember {
  readonly memberIdx: number;
  readonly values: Readonly<Record<string, string>>;
  readonly indices: Readonly<Record<string, number>>;
}

/** Decompose `g.count` members across `g.partitions` into partition values and 1-based within-set indices. */
function decomposeGroupMembers(g: VGroup): GroupMember[] {
  if (!Number.isInteger(g.count) || g.count <= 0) return [];
  if (!g.partitions.length) {
    return Array.from({ length: g.count }, (_, memberIdx) => ({ memberIdx, values: {}, indices: {} }));
  }

  const rawValues: Record<string, string>[] = [];
  const walk = (depth: number, subCount: number, acc: Record<string, string>): boolean => {
    if (!Number.isInteger(subCount) || subCount < 0) return false;
    if (depth === g.partitions.length) {
      for (let i = 0; i < subCount; i++) rawValues.push({ ...acc });
      return true;
    }
    const p = g.partitions[depth];
    if (p.sizes) {
      const entries = Object.entries(p.sizes);
      const totalSizes = entries.reduce((sum, [, sz]) => sum + sz, 0);
      if (totalSizes <= 0 || totalSizes !== g.count) return false;
      for (const [val, sz] of entries) {
        const childCount = depth === 0 ? sz : (sz * subCount) / totalSizes;
        if (!walk(depth + 1, childCount, { ...acc, [p.key]: val })) return false;
      }
      return true;
    }
    if (!Number.isInteger(p.count) || p.count <= 0) return false;
    const childCount = subCount / p.count;
    for (let i = 1; i <= p.count; i++) {
      if (!walk(depth + 1, childCount, { ...acc, [p.key]: String(i) })) return false;
    }
    return true;
  };

  if (!walk(0, g.count, {}) || rawValues.length !== g.count) {
    return Array.from({ length: g.count }, (_, memberIdx) => ({ memberIdx, values: {}, indices: {} }));
  }

  const bucketCounts = new Map<string, number>();
  return rawValues.map((values, memberIdx) => {
    const indices: Record<string, number> = {};
    for (const p of g.partitions) {
      const scopeParts = p.per?.length ? p.per.map((pk) => values[pk] ?? '') : [];
      const bucketKey = `${p.key}\u0000${scopeParts.join('\u0000')}\u0000${values[p.key] ?? ''}`;
      const nextIdx = (bucketCounts.get(bucketKey) ?? 0) + 1;
      bucketCounts.set(bucketKey, nextIdx);
      indices[p.key] = nextIdx;
    }
    return { memberIdx, values, indices };
  });
}

function matchesFilterExpr(val: string, expr: string): boolean {
  return expr.split(',').some((rawPart) => {
    const part = rawPart.trim();
    if (!part) return false;
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      if (!/^\d+$/.test(val)) return false;
      const num = Number(val);
      return num >= Number(range[1]) && num <= Number(range[2]);
    }
    return part === val;
  });
}

function passesFilters(member: GroupMember, filters: Readonly<Record<string, string>>): boolean {
  for (const [k, expr] of Object.entries(filters)) {
    const val = k.endsWith('.index')
      ? (member.indices[k.slice(0, -6)] !== undefined ? String(member.indices[k.slice(0, -6)]) : undefined)
      : member.values[k];
    if (val === undefined || !matchesFilterExpr(val, expr)) return false;
  }
  return true;
}

function evaluateInstanceKey(member: GroupMember, keyTemplate: string): string | undefined {
  const vars = keyVars(keyTemplate);
  if (!vars.length) return undefined;
  let missing = false;
  const rendered = keyTemplate.replace(/\$\{([\w.-]+)\}/g, (_match, varName: string) => {
    if (varName.endsWith('.index')) {
      const idx = member.indices[varName.slice(0, -6)];
      if (idx === undefined) {
        missing = true;
        return '';
      }
      return String(idx);
    }
    const val = member.values[varName];
    if (val === undefined) {
      missing = true;
      return '';
    }
    return val;
  });
  return missing ? undefined : rendered;
}

function groupIntoInstances(members: readonly GroupMember[], end: VEnd): Map<string, GroupMember[]> {
  const filtered = members.filter((m) => passesFilters(m, end.filters));
  const instances = new Map<string, GroupMember[]>();
  if (!end.key) {
    if (filtered.length) instances.set('', filtered);
    return instances;
  }
  for (const m of filtered) {
    const k = evaluateInstanceKey(m, end.key);
    if (k === undefined) continue;
    const list = instances.get(k);
    if (list) list.push(m);
    else instances.set(k, [m]);
  }
  return instances;
}

function pairInstances(
  link: VLink,
  fromInstances: ReadonlyMap<string, GroupMember[]>,
  toInstances: ReadonlyMap<string, GroupMember[]>,
): [GroupMember[], GroupMember[]][] {
  const pairs: [GroupMember[], GroupMember[]][] = [];
  if (link.map.length > 0) {
    for (const entry of link.map) {
      const toDevs = link.to.key ? toInstances.get(entry.to) : toInstances.get('');
      if (!toDevs?.length) continue;
      for (const fromKey of entry.from) {
        const fromDevs = link.from.key ? fromInstances.get(fromKey) : fromInstances.get('');
        if (fromDevs?.length) pairs.push([fromDevs, toDevs]);
      }
    }
    return pairs;
  }

  if (link.from.key && link.to.key) {
    for (const [k, fromDevs] of fromInstances) {
      const toDevs = toInstances.get(k);
      if (fromDevs.length && toDevs?.length) pairs.push([fromDevs, toDevs]);
    }
    return pairs;
  }

  if (link.from.key && !link.to.key) {
    const allTo = toInstances.get('');
    if (!allTo?.length) return pairs;
    for (const [, fromDevs] of fromInstances) {
      if (fromDevs.length) pairs.push([fromDevs, allTo]);
    }
    return pairs;
  }

  const allFrom = fromInstances.get('');
  if (!allFrom?.length) return pairs;
  if (link.to.key) {
    if (link.pattern === 'round-robin') {
      for (const [, toDevs] of toInstances) {
        if (toDevs.length) pairs.push([allFrom, toDevs]);
      }
      return pairs;
    }
    const allTo = [...toInstances.values()].flat().sort((a, b) => a.memberIdx - b.memberIdx);
    if (allTo.length) pairs.push([allFrom, allTo]);
    return pairs;
  }
  const allTo = toInstances.get('');
  if (allTo?.length) pairs.push([allFrom, allTo]);
  return pairs;
}

/**
 * Expand `links` in `topo` order against `groups`, advancing per-device pool port cursors sequentially across links.
 */
export function expandVirtualLinks(
  groups: readonly VGroup[],
  links: readonly VLink[],
): Map<VLink, RawPortPair[]> {
  const groupByName = new Map(groups.map((g) => [g.name, g]));
  const membersByGroup = new Map(groups.map((g) => [g.name, decomposeGroupMembers(g)]));
  const portCursors = new Map<string, Map<string, number>[]>();
  for (const g of groups) {
    portCursors.set(
      g.name,
      Array.from({ length: Math.max(0, g.count) }, () => new Map<string, number>()),
    );
  }

  const nextPoolPort = (group: VGroup, memberIdx: number, pool: string): string => {
    const devCursors = portCursors.get(group.name)?.[memberIdx];
    const names = group.poolNames[pool] ?? [];
    if (!devCursors) return '';
    const at = devCursors.get(pool) ?? 0;
    devCursors.set(pool, at + 1);
    return at < names.length ? names[at] : '';
  };

  const out = new Map<VLink, RawPortPair[]>();

  for (const link of links) {
    const fromGroup = groupByName.get(link.from.group);
    const toGroup = groupByName.get(link.to.group);
    if (!fromGroup || !toGroup || link.perPair <= 0) {
      out.set(link, []);
      continue;
    }

    const fromMembers = membersByGroup.get(fromGroup.name) ?? [];
    const toMembers = membersByGroup.get(toGroup.name) ?? [];
    const fromInstances = groupIntoInstances(fromMembers, link.from);
    const toInstances = groupIntoInstances(toMembers, link.to);
    const instancePairs = pairInstances(link, fromInstances, toInstances);
    if (!instancePairs.length) {
      out.set(link, []);
      continue;
    }

    const sameGroup = fromGroup.name === toGroup.name;
    const linkPairs: RawPortPair[] = [];

    const emitPair = (fromDev: GroupMember, toDev: GroupMember): void => {
      for (let k = 0; k < link.perPair; k++) {
        linkPairs.push({
          fromMemberIdx: fromDev.memberIdx,
          fromPoolPort: nextPoolPort(fromGroup, fromDev.memberIdx, link.from.ports),
          toMemberIdx: toDev.memberIdx,
          toPoolPort: nextPoolPort(toGroup, toDev.memberIdx, link.to.ports),
        });
      }
    };

    const rrCursor = new Map<GroupMember[], number>();
    for (const [fromDevs, toDevs] of instancePairs) {
      if (!toDevs.length) continue;
      const sameInstance =
        sameGroup &&
        fromDevs.length === toDevs.length &&
        fromDevs.every((d, idx) => d.memberIdx === toDevs[idx].memberIdx);
      switch (link.pattern) {
        case 'mesh': {
          for (const fromDev of fromDevs) {
            for (const toDev of toDevs) {
              if (sameInstance && toDev.memberIdx <= fromDev.memberIdx) continue;
              if (sameGroup && toDev.memberIdx === fromDev.memberIdx) continue;
              emitPair(fromDev, toDev);
            }
          }
          break;
        }
        case 'round-robin': {
          if (sameInstance) {
            if (toDevs.length > 1) {
              for (let i = 0; i < fromDevs.length; i++) {
                emitPair(fromDevs[i], toDevs[(i + 1) % toDevs.length]);
              }
            }
          } else {
            let rrAt = rrCursor.get(toDevs) ?? 0;
            for (let i = 0; i < fromDevs.length; i++, rrAt++) {
              let peer = toDevs[rrAt % toDevs.length];
              if (sameGroup && peer.memberIdx === fromDevs[i].memberIdx && toDevs.length > 1) {
                peer = toDevs[(rrAt + 1) % toDevs.length];
              }
              emitPair(fromDevs[i], peer);
            }
            rrCursor.set(toDevs, rrAt);
          }
          break;
        }
        default: {
          const _exhaustive: never = link.pattern;
          void _exhaustive;
        }
      }
    }

    out.set(link, linkPairs);
  }

  return out;
}

/** Expand a single `link` in the context of `virtual` (preserving shared-pool cursor offsets from earlier links). */
export function expandVirtualLink(virtual: VirtualTopo, link: VLink): RawPortPair[] {
  if (virtual.links[link.index] === link) {
    return expandVirtualLinks(virtual.groups, virtual.links).get(link) ?? [];
  }
  const effectiveLinks =
    link.index >= 0 && link.index < virtual.links.length
      ? virtual.links.map((l, i) => (i === link.index ? link : l))
      : [link];
  return expandVirtualLinks(virtual.groups, effectiveLinks).get(link) ?? [];
}
