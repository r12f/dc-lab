import { isSelfInstanceLink, keyVars, mapDisplayFanIn, type VEnd, type VLink } from './virtual';

const fmt = (n?: number) => (n === undefined ? '?' : Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1));
const keyName = (e: VEnd) => keyVars(e.key ?? '').join('.');
const filters = (e: VEnd) => Object.entries(e.filters).map(([k, v]) => ` ${k} ${v}`).join('');

/**
 * A link spec as two lines of text: its name and total links; how instances pair (by map, by equal key, or all),
 * the pattern with devices per pair, and the ports one device uses on each side.
 */
export function ruleText(l: VLink): [string, string] {
  const fk = keyName(l.from); const tk = keyName(l.to);
  const fanIn = l.fanIn ?? (l.map.length ? mapDisplayFanIn(l) : 1);
  const pairing = l.map.length
    ? fk && tk
      ? `${fanIn} ${l.from.group} ${fk}${fanIn === 1 ? '' : 's'} → 1 ${l.to.group} ${tk} (map)`
      : `${l.from.group}${fk ? ` ${fk}` : ''} → ${l.to.group}${tk ? ` ${tk}` : ''} (map needs ${
          !fk && !tk ? 'from.key, to.key' : !fk ? 'from.key' : 'to.key'
        })`
    : fk && tk ? `${l.from.group} ${fk} k → ${l.to.group} ${tk} k`
      : fk ? `each ${l.from.group} ${fk} → all ${l.to.group}${filters(l.to)}`
        : tk ? `all ${l.from.group}${filters(l.from)} → each ${l.to.group} ${tk}`
          : `all ${l.from.group}${filters(l.from)} → all ${l.to.group}${filters(l.to)}`;
  const shape = l.pattern === 'mesh'
    ? `mesh ${fmt(l.fromSize)} x ${fmt(l.toSize)} per pair`
    : `round-robin ${fmt(l.fromSize)} over ${fmt(l.toSize)}`;
  let ports = '';
  if (l.fromPorts !== undefined && l.toPorts !== undefined) {
    if (l.from.group === l.to.group && l.from.ports === l.to.ports && isSelfInstanceLink(l)) {
      const perDev = l.pattern === 'mesh' ? l.fromPorts : l.fromPorts + l.toPorts;
      const exact = l.fromPortsExact !== false && l.toPortsExact !== false;
      ports = ` · each ${l.from.group} ${exact ? '' : '≤ '}${fmt(perDev)} ${l.from.ports}`;
    } else {
      const fBound = l.fromPortsExact === false ? '≤ ' : '';
      const tBound = l.toPortsExact === false ? '≤ ' : '';
      ports = ` · each ${l.from.group} ${fBound}${fmt(l.fromPorts)} ${l.from.ports} · each ${l.to.group} ${tBound}${fmt(l.toPorts)} ${l.to.ports}`;
    }
  }
  return [`${l.name} · ${fmt(l.links)} links`, `${pairing} · ${shape}${l.perPair > 1 ? ` x${l.perPair}` : ''}${ports}`];
}

/** Full detail of a link spec (hover): both ends with key, filters and pool, and the map. */
export function ruleDetail(l: VLink): string {
  const end = (e: VEnd) => `${e.group}${e.key ? ` by ${e.key}` : ''}${Object.keys(e.filters).length ? ` where ${Object.entries(e.filters).map(([k, v]) => `${k}=${v}`).join(', ')}` : ''} [${e.ports}]`;
  return [
    `${l.name}: ${l.pattern}, ${l.perPair} per pair`,
    `from ${end(l.from)}`,
    `to ${end(l.to)}`,
    ...(l.map.length ? [`map: ${l.map.map((m) => `${m.from.join('+')}→${m.to}`).join(', ')}`] : []),
    `${fmt(l.links)} links`,
  ].join('\n');
}
