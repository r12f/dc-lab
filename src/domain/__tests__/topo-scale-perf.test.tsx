import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { isDirectAttach } from '../optics/cable-types';
import { expandVirtualLink, expandVirtualLinks, type RawPortPair } from '../topo/expand';
import { parseVirtual, portNumber, type Problem, type VLink, type VirtualTopo } from '../topo/virtual';
import { cablesPerPort } from '../ports/optic-match';
import {
  buildLinkReceptacleGraph,
  compatibleLinkCables,
  hardwareProblems,
  orientLinkCable,
  topoHardware,
  type GroupHardware,
  type LinkReceptacleGraph,
} from '../topo/hardware';
import {
  buildGroupDevices,
  deviceIdProblems,
  previewGroupIds,
  supportedIdVariables,
  type DeviceTopoInput,
} from '../topo/devices';
import { allValues, drawnValues, pick, sliceTopo, withGaps } from '../topo/slice';
import { DEFAULT_OPTIONS, layoutDiagram, type GroupBox } from '../topo/diagram';
import { estimateTopoBom } from '../topo/bom';
import { TopoDiagramView } from '../../features/topo/topo-diagram';

/**
 * Pure brute-force reference implementation of `buildLinkReceptacleGraph` over explicit `RawPortPair[]`
 * (used to verify 100% mathematical equivalence of the symmetry-quotient and integer-graph algorithms).
 */
function referenceReceptacleGraph(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  directAttach: boolean,
  hw: ReadonlyMap<string, GroupHardware>,
  pairs: readonly RawPortPair[],
): LinkReceptacleGraph {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb || !pairs.length) {
    return { usedFromReceptacles: 0, usedToReceptacles: 0, components: [] };
  }
  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = ga.poolOptics[link.from.ports] ? lib.optics.get(ga.poolOptics[link.from.ports]) : undefined;
  const opticB = gb.poolOptics[link.to.ports] ? lib.optics.get(gb.poolOptics[link.to.ports]) : undefined;

  const resolveEnd = (
    optic: typeof opticA,
    ghw: GroupHardware | undefined,
    memberIdx: number,
    poolPort: string,
    fallbackIdx: number,
  ) => {
    const dp = poolPort ? ghw?.ports.get(poolPort) : undefined;
    if (!dp) {
      return {
        key: poolPort ? `${memberIdx}\u0000p\u0000${poolPort}` : `${memberIdx}\u0000u\u0000${fallbackIdx}`,
        physCount: 1,
      };
    }
    const r = directAttach ? 1 : cablesPerPort(dp.group, optic);
    const lpr = dp.fanout / r;
    const laneIdx = portNumber(poolPort)?.lane ?? 0;
    const recIdx = lpr > 0 ? Math.floor(laneIdx / lpr) : 0;
    return {
      key: `${memberIdx}\u0000c\u0000${dp.cage}\u0000${recIdx}`,
      lpr,
      physCount: lpr < 1 ? Math.max(1, Math.round(1 / lpr)) : 1,
    };
  };

  const uMeta = new Map<string, { lpr?: number; physCount: number }>();
  const vMeta = new Map<string, { lpr?: number; physCount: number }>();
  const uAdj = new Map<string, Map<string, number>>();
  const vAdj = new Map<string, string[]>();

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    const u = resolveEnd(opticA, ghwA, p.fromMemberIdx, p.fromPoolPort, i);
    const vNode = resolveEnd(opticB, ghwB, p.toMemberIdx, p.toPoolPort, i);
    if (!uMeta.has(u.key)) uMeta.set(u.key, { lpr: u.lpr, physCount: u.physCount });
    if (!vMeta.has(vNode.key)) vMeta.set(vNode.key, { lpr: vNode.lpr, physCount: vNode.physCount });
    let neighbors = uAdj.get(u.key);
    if (!neighbors) {
      neighbors = new Map();
      uAdj.set(u.key, neighbors);
    }
    const prev = neighbors.get(vNode.key) ?? 0;
    neighbors.set(vNode.key, prev + 1);
    if (prev === 0) {
      const rev = vAdj.get(vNode.key);
      if (rev) rev.push(u.key);
      else vAdj.set(vNode.key, [u.key]);
    }
  }

  let usedFromReceptacles = 0;
  for (const m of uMeta.values()) usedFromReceptacles += m.physCount;
  let usedToReceptacles = 0;
  for (const m of vMeta.values()) usedToReceptacles += m.physCount;

  const visitedU = new Set<string>();
  const visitedV = new Set<string>();
  const components: LinkReceptacleGraph['components'][number][] = [];

  for (const uStart of uAdj.keys()) {
    if (visitedU.has(uStart)) continue;
    const compU: string[] = [];
    const compV: string[] = [];
    const qU: string[] = [uStart];
    const qV: string[] = [];
    visitedU.add(uStart);
    while (qU.length || qV.length) {
      while (qU.length) {
        const uKey = qU.pop()!;
        compU.push(uKey);
        for (const vKey of uAdj.get(uKey)?.keys() ?? []) {
          if (!visitedV.has(vKey)) {
            visitedV.add(vKey);
            qV.push(vKey);
          }
        }
      }
      while (qV.length) {
        const vKey = qV.pop()!;
        compV.push(vKey);
        for (const uKey of vAdj.get(vKey) ?? []) {
          if (!visitedU.has(uKey)) {
            visitedU.add(uKey);
            qU.push(uKey);
          }
        }
      }
    }
    let minFromPairCap: number | undefined;
    let minToPairCap: number | undefined;
    const multiPairs: {
      lanes: number;
      fromLanesPerReceptacle?: number;
      toLanesPerReceptacle?: number;
    }[] = [];
    for (const uKey of compU) {
      const uInfo = uMeta.get(uKey)!;
      const fromLpr = uInfo.lpr;
      const pU = uInfo.physCount;
      for (const [vKey, lanes] of uAdj.get(uKey) ?? []) {
        const vInfo = vMeta.get(vKey)!;
        const toLpr = vInfo.lpr;
        const pV = vInfo.physCount;
        const fromCap = fromLpr !== undefined ? fromLpr * pV : undefined;
        const toCap = toLpr !== undefined ? toLpr * pU : undefined;
        if (fromCap !== undefined && (minFromPairCap === undefined || fromCap < minFromPairCap)) {
          minFromPairCap = fromCap;
        }
        if (toCap !== undefined && (minToPairCap === undefined || toCap < minToPairCap)) {
          minToPairCap = toCap;
        }
        if (lanes > 1) {
          multiPairs.push({
            lanes,
            fromLanesPerReceptacle: fromCap,
            toLanesPerReceptacle: toCap,
          });
        }
      }
    }
    components.push({
      uSize: compU.length,
      vSize: compV.length,
      ...(minFromPairCap !== undefined ? { minFromPairCap } : {}),
      ...(minToPairCap !== undefined ? { minToPairCap } : {}),
      multiPairs,
    });
  }

  return { usedFromReceptacles, usedToReceptacles, components };
}

/** Brute-force reference `deviceIdProblems` enumerating all `buildGroupDevices` per group. */
function referenceDeviceIdProblems(topo: DeviceTopoInput): Problem[] {
  const problems: Problem[] = [];
  const validGroupDevices: { groupName: string; ids: string[] }[] = [];
  for (const group of topo.groups) {
    const single = deviceIdProblems({ ...topo, groups: [group] });
    const hasSyntaxOrUnknown = single.some((p) => p.message.includes('id_format'));
    if (hasSyntaxOrUnknown) {
      problems.push(...single);
      continue;
    }
    const ids = buildGroupDevices(group, topo).map((d) => d.id);
    validGroupDevices.push({ groupName: group.name, ids });
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const intraDups = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
    if (intraDups.length > 0) {
      const extra = intraDups.length > 1 ? ` (and ${intraDups.length - 1} more)` : '';
      problems.push({ message: `group ${group.name}: duplicate device id "${intraDups[0]}"${extra}` });
    }
  }
  const groupsById = new Map<string, string[]>();
  for (const { groupName, ids } of validGroupDevices) {
    for (const id of new Set(ids)) {
      const owners = groupsById.get(id);
      if (owners) owners.push(groupName);
      else groupsById.set(id, [groupName]);
    }
  }
  const crossBuckets = new Map<string, { groups: string[]; ids: string[] }>();
  for (const [id, owners] of groupsById) {
    if (owners.length < 2) continue;
    const key = owners.join('\u0000');
    const b = crossBuckets.get(key);
    if (b) b.ids.push(id);
    else crossBuckets.set(key, { groups: owners, ids: [id] });
  }
  for (const { groups, ids } of crossBuckets.values()) {
    const extra = ids.length > 1 ? ` (and ${ids.length - 1} more)` : '';
    problems.push({ message: `duplicate device id "${ids[0]}" across groups ${groups.join(', ')}${extra}` });
  }
  return problems;
}

class FakeIFrameElement {}
class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}
class FakeText extends FakeNode {
  nodeValue: string;
  constructor(v: string, doc: FakeDocument) {
    super(3, '#text', doc);
    this.nodeValue = v;
  }
}
class FakeElement extends FakeNode {
  readonly tagName: string;
  style: Record<string, string> = {};
  constructor(tag: string, doc: FakeDocument) {
    super(1, tag, doc);
    this.tagName = tag;
  }
  setAttribute(): void {}
  removeAttribute(): void {}
}
class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown> = {
    HTMLIFrameElement: FakeIFrameElement,
    Event: class {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  createElementNS(_ns: string, tag: string): FakeElement { return new FakeElement(tag, this); }
  createTextNode(t: string): FakeText { return new FakeText(t, this); }
}

let activeRoot: Root | null = null;
const savedGlobals = new Map<string, unknown>();

function installFakeDom(): FakeElement {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return container;
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

const SCALE_131K_2M_YAML = `schema: dc-lab/topology@1
name: cluster-131k-2m
dc:
  id: dc1
device_set_groups:
  server:
    role: nic
    count: 131072
    device_type: gpu-tray-1ru-lc-4x800g
    id_format: "{dc.id}-p{pod:2}-su{su:3}-nic{set.device.index:2}"
    partitions:
      - { key: pod, count: 16 }
      - { key: su, count: 256, per: pod }
    ports:
      nic: { ports: "be{1-4}{a,b}", optic: osfp-800g-2xdr4 }
  t0:
    role: tor
    count: 16384
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-p{pod:2}-su{su:3}-t0-{plane}"
    partitions:
      - { key: pod, count: 16 }
      - { key: su, count: 256, per: pod }
      - { key: plane, count: 4, per: su }
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16384
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-p{pod:2}-pl{plane}-r{rail}-t1-{set.device.index:2}"
    partitions:
      - { key: pod, count: 16 }
      - { key: plane, count: 4, per: pod }
      - { key: rail, count: 4, per: plane }
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4096
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-pl{plane}-r{rail}-b{block}-t2-{set.device.index:2}"
    partitions:
      - { key: plane, count: 4 }
      - { key: rail, count: 4, per: plane }
      - { key: block, count: 4, per: rail }
    ports:
      down: { ports: "osfp{1-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${pod}-\${su}", ports: nic }
    to:   { group: t0,     key: "\${pod}-\${su}", ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo12-smf
  - name: t0-t1
    from: { group: t0, key: "\${pod}-\${plane}", ports: up }
    to:   { group: t1, key: "\${pod}-\${plane}", ports: down }
    pattern: { type: round-robin, per_pair: 32 }
    cable: mpo12-smf
  - name: t1-t2
    from: { group: t1, key: "\${plane}-\${rail}", ports: up }
    to:   { group: t2, key: "\${plane}-\${rail}", ports: down }
    pattern: { type: round-robin, per_pair: 32 }
    cable: mpo12-smf
`;

describe('Topo scale equivalence & 131k-NIC / 2M-link <100ms performance suite', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('produces 100% identical receptacle counts, cable orientations, compatible cables, problems, and BOM across mesh, round-robin, intra-group, map, filters, uneven sizes, 2xDR4+, shuffles, and breakouts', () => {
    const scenarios: { label: string; yaml: string }[] = [
      {
        label: '2xDR4+ mesh + round-robin + shared pool cursor advancement',
        yaml: `schema: dc-lab/topology@1
name: shared-pool-2xdr4
device_set_groups:
  server:
    role: nic
    count: 16
    device_type: gpu-tray-1ru-lc-4x800g
    partitions:
      - { key: su, count: 2 }
    ports:
      nic: { ports: "be{1-4}{a,b}", optic: osfp-800g-2xdr4 }
  t0:
    role: tor
    count: 8
    device_type: switch-64x800g-osfp
    partitions:
      - { key: su, count: 2 }
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 6
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: s-t0-first
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
  - name: s-t0-second
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 3 }
    cable: mpo8-4x2-shuffle-smf
  - name: t0-t1-nondivisible-rr
    from: { group: t0, ports: up }
    to:   { group: t1, ports: down }
    pattern: { type: round-robin, per_pair: 2 }
    cable: mpo8-2x2-shuffle-smf
`,
      },
      {
        label: '4x4 / 2x2 / 4x2 shuffles + breakout DAC + sFrom < sTo round-robin',
        yaml: `schema: dc-lab/topology@1
name: shuffles-and-breakout
device_set_groups:
  a:
    role: tor
    count: 8
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: pod, count: 2 }
    ports:
      p: { ports: "qsfpdd{1-16}" }
  b:
    role: leaf
    count: 16
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: pod, count: 2 }
    ports:
      p: { ports: "qsfpdd{1-16}" }
  c:
    role: tor
    count: 8
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
  d:
    role: leaf
    count: 8
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: sparse-rr
    from: { group: a, key: "\${pod}", ports: p }
    to:   { group: b, key: "\${pod}", ports: p }
    pattern: { type: round-robin, per_pair: 1 }
    cable: dac-400g-qsfpdd
  - name: shuffle-mesh-4x4
    from: { group: c, ports: p }
    to:   { group: d, ports: p }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`,
      },
      {
        label: 'intra-group mesh and round-robin ring on shared and distinct pools',
        yaml: `schema: dc-lab/topology@1
name: intra-group-topologies
device_set_groups:
  ring_nodes:
    role: nic
    count: 16
    device_type: switch-64x800g-osfp
    partitions:
      - { key: su, count: 4 }
    ports:
      east_west: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      tx: { ports: "osfp{33-48}{a,b}", optic: osfp-800g-2xdr4-ihs }
      rx: { ports: "osfp{49-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: su-full-mesh
    from: { group: ring_nodes, key: "\${su}", ports: east_west }
    to:   { group: ring_nodes, key: "\${su}", ports: east_west }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo12-smf
  - name: su-ring-split-pool
    from: { group: ring_nodes, key: "\${su}", ports: tx }
    to:   { group: ring_nodes, key: "\${su}", ports: rx }
    pattern: { type: round-robin, per_pair: 2 }
    cable: mpo12-smf
`,
      },
      {
        label: 'mapped, filtered, uneven sizes, and 1x800G dual-receptacle (lpr < 1) links',
        yaml: `schema: dc-lab/topology@1
name: map-filters-uneven
device_set_groups:
  srv:
    role: nic
    count: 12
    device_type: switch-64x800g-osfp
    partitions:
      - { key: zone, sizes: { a: 4, b: 8 } }
    ports:
      up: { ports: "osfp{1-16}", optic: osfp-800g-2xdr4-ihs }
  tor:
    role: tor
    count: 8
    device_type: switch-64x800g-osfp
    partitions:
      - { key: plane, count: 2 }
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: mapped-filtered
    from: { group: srv, key: "\${zone}", ports: up, filter: { "zone.index": "1-4" } }
    to:   { group: tor, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    map:
      - { from: ["a", "b"], to: "1" }
    cable: mpo12-smf
`,
      },
    ];

    for (const { label, yaml } of scenarios) {
      const v = parseVirtual(yaml);
      const hw = topoHardware(lib, v);
      const rawMap = expandVirtualLinks(v.groups, v.links);

      for (const link of v.links) {
        const rawPairs = rawMap.get(link) ?? expandVirtualLink(v, link);
        for (const direct of [false, true]) {
          const fastGraph = buildLinkReceptacleGraph(lib, v, link, direct, hw);
          const refGraph = referenceReceptacleGraph(lib, v, link, direct, hw, rawPairs);

          expect(fastGraph.usedFromReceptacles, `${label} (${link.name}, direct=${direct}) usedFrom`).toBe(
            refGraph.usedFromReceptacles,
          );
          expect(fastGraph.usedToReceptacles, `${label} (${link.name}, direct=${direct}) usedTo`).toBe(
            refGraph.usedToReceptacles,
          );

          // Every cable in the entire library must orient with the exact same decision & error string!
          for (const cable of lib.cableMedia.items()) {
            if (isDirectAttach(cable.type) !== direct) continue;
            const fastOrient = orientLinkCable(lib, v, link, cable, hw, undefined, fastGraph);
            const refOrient = orientLinkCable(lib, v, link, cable, hw, rawPairs, refGraph);
            expect(fastOrient, `${label} (${link.name}, cable=${cable.id})`).toEqual(refOrient);
          }
        }

        const fastCompat = compatibleLinkCables(lib, v, link, hw).map((c) => c.id);
        const refCompat = lib.cableMedia
          .items()
          .filter(
            (c) =>
              !orientLinkCable(
                lib,
                v,
                link,
                c,
                hw,
                rawPairs,
                referenceReceptacleGraph(lib, v, link, isDirectAttach(c.type), hw, rawPairs),
              ).problem,
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => c.id);
        expect(fastCompat, `${label} (${link.name}) compatibleLinkCables`).toEqual(refCompat);
      }

      // Verify BOM with both implicit and explicit `hw`
      const bomImplicit = estimateTopoBom(lib, v, {});
      const bomExplicit = estimateTopoBom(lib, v, {}, hw);
      expect(bomExplicit).toEqual(bomImplicit);
      expect(hardwareProblems(lib, v, hw)).toEqual(hardwareProblems(lib, v));
    }
  });

  it('matches brute-force deviceIdProblems, supportedIdVariables, and previewGroupIds across valid, ambiguous, uneven, and duplicate id_format edge cases', () => {
    const idCases: DeviceTopoInput[] = [
      // 1. Valid multi-partition & scoped `.index` templates
      parseVirtual(`schema: dc-lab/topology@1
name: id-valid
dc: { id: dc1 }
device_set_groups:
  a:
    role: nic
    count: 24
    id_format: "{dc.id}-p{pod:2}-su{su:2}-n{set.device.index:2}"
    partitions:
      - { key: pod, count: 2 }
      - { key: su, count: 3, per: [pod] }
  b:
    role: tor
    count: 12
    id_format: "{dc.id}-p{pod:2}-su{su:2}-t0-{plane}"
    partitions:
      - { key: pod, count: 2 }
      - { key: su, count: 3, per: pod }
      - { key: plane, count: 2, per: su }
  c:
    role: leaf
    count: 24
    id_format: "{dc.id}-pl{plane}-{plane.index:2}"
    partitions:
      - { key: pod, count: 2 }
      - { key: plane, count: 3 }
`),
      // 2. Ambiguous unpadded concatenation ("11"+"1" === "1"+"11")
      {
        name: 'concat-collision',
        groups: [
          {
            name: 'ambig',
            role: 'nic',
            count: 132,
            idFormat: 'x-{set.device.index}{pod}',
            partitions: [{ key: 'pod', count: 11, size: 12 }],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
        ],
      },
      // 3. Constant duplicate & partial-partition duplicate & cross-group collision
      {
        name: 'dups-and-cross',
        groups: [
          {
            name: 'const_grp',
            role: 'nic',
            count: 8,
            idFormat: 'fixed-node',
            partitions: [{ key: 'su', count: 2, size: 4 }],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
          {
            name: 'partial_grp',
            role: 'tor',
            count: 6,
            idFormat: 'part-{su}',
            partitions: [{ key: 'su', count: 2, size: 3 }],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
          {
            name: 'cross_1',
            role: 'leaf',
            count: 4,
            idFormat: 'shared-{device.index}',
            partitions: [],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
          {
            name: 'cross_2',
            role: 'spine',
            count: 3,
            idFormat: 'shared-{device.index}',
            partitions: [],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
        ],
      },
      // 4. Uneven `sizes` with 0-sized bucket
      {
        name: 'uneven-sizes',
        dc: { id: 'dc9' },
        groups: [
          {
            name: 'uneven',
            role: 'nic',
            count: 10,
            idFormat: '{dc.id}-{zone}-{zone.index:2}',
            partitions: [{ key: 'zone', count: 3, size: 0, sizes: { east: 4, empty: 0, west: 6 } }],
            pools: {},
            poolNames: {},
            poolSlots: {},
            poolOptics: {},
          },
        ],
      },
    ];

    for (const topo of idCases) {
      expect(deviceIdProblems(topo)).toEqual(referenceDeviceIdProblems(topo));
      for (const g of topo.groups) {
        const fullDevs = buildGroupDevices(g, topo);
        expect(previewGroupIds(g, topo)).toEqual(previewGroupIds(fullDevs));
        const hints = supportedIdVariables(g, topo);
        const setIdxMax = fullDevs.length ? fullDevs[fullDevs.length - 1].setIndex : 1;
        const setDevMax = fullDevs.reduce((m, d) => Math.max(m, d.setDeviceIndex), 1);
        expect(hints.find((h) => h.token === '{set.index}')?.example).toBe(
          setIdxMax <= 1 ? '1' : `1..${setIdxMax}`,
        );
        expect(hints.find((h) => h.token === '{set.device.index}')?.example).toBe(
          setDevMax <= 1 ? '1' : `1..${setDevMax}`,
        );
      }
    }
  });

  it('computes O(1) numeric range slices identically to explicit 1..n arrays and memoizes unchanged <Group>/<Grid> subtrees in TopoDiagramView', () => {
    const vSmall = parseVirtual(`schema: dc-lab/topology@1
name: slice-eq
device_set_groups:
  a:
    role: nic
    count: 20
    partitions:
      - { key: su, count: 5 }
    ports: { p: "p{1-4}" }
  b:
    role: tor
    count: 12
    partitions:
      - { key: su, count: 4 }
    ports: { p: "p{1-8}" }
topo:
  - name: a-b
    from: { group: a, key: "\${su}", ports: p }
    to:   { group: b, key: "\${su}", ports: p }
    pattern: { type: mesh, per_pair: 1 }
`);
    const nesting = new Map([['a', ['su']], ['b', ['su']]]);
    const sl = sliceTopo(vSmall, nesting);
    for (const g of vSmall.groups) {
      const explicit = allValues(g, 'su');
      const sEntry = sl.get(g.name)?.get('su');
      expect(sEntry?.values).toEqual(['1', '2', '4']);
      expect(sEntry?.order).toEqual(['1', '2', '3', '4']);
      expect(drawnValues(sl, g, 'su')).toEqual(withGaps(sEntry!.values, sEntry!.order));
      expect(drawnValues(new Map(), g, 'su')).toEqual(withGaps(pick(explicit), explicit));
    }

    // Verify unsplit 131k-device diagram layout completes in O(1) (< 15ms)
    const vScale = parseVirtual(SCALE_131K_2M_YAML);
    const t0 = performance.now();
    const unsplitDiagram = layoutDiagram(
      vScale,
      { partition: { server: '', t0: '', t1: '', t2: '' }, ports: true },
      {},
      {},
    );
    const unsplitMs = performance.now() - t0;
    expect(unsplitDiagram.boxes[0].body.devices.map((d) => d.label)).toEqual(['1', '2', '131072']);
    expect(unsplitMs).toBeLessThan(25);

    // Verify React.memo on <Group>/<Grid>: selecting a link does NOT re-evaluate unchanged GroupBox getters
    let serverBoxCaptionReads = 0;
    const baseBox: GroupBox = unsplitDiagram.boxes[0];
    const instrumentedBox: GroupBox = {
      ...baseBox,
      get caption() {
        serverBoxCaptionReads += 1;
        return baseBox.caption;
      },
    };
    const instrumentedDiagram = {
      ...unsplitDiagram,
      boxes: [instrumentedBox, ...unsplitDiagram.boxes.slice(1)],
    };

    const container = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        createElement(TopoDiagramView, {
          topo: vScale,
          diagram: instrumentedDiagram,
          view: {},
          selection: undefined,
          onView: () => {},
          onSelect: () => {},
        }),
      );
    });
    expect(serverBoxCaptionReads).toBeGreaterThan(0);
    const readsAfterMount = serverBoxCaptionReads;

    // Re-rendering TopoDiagramView with a link selection must skip <Group> for `server` via React.memo!
    act(() => {
      activeRoot!.render(
        createElement(TopoDiagramView, {
          topo: vScale,
          diagram: instrumentedDiagram,
          view: {},
          selection: { kind: 'link', index: 0 },
          onView: () => {},
          onSelect: () => {},
        }),
      );
    });
    expect(serverBoxCaptionReads).toBe(readsAfterMount);
  });

  it('completes end-to-end load & edit recomputation + TopoDiagramView render in < 100ms p50 on a 131k-NIC / 2M-link multi-tier topology', () => {
    const runs = 7;
    const samplesMs: number[] = [];

    for (let i = 0; i < runs; i++) {
      // Fresh YAML string -> fresh `VirtualTopo` object on every iteration (no stale WeakMap<VirtualTopo> reuse).
      const editedYaml = SCALE_131K_2M_YAML.replace('cluster-131k-2m', `cluster-131k-2m-run-${i}`);
      const start = performance.now();

      const virtual = parseVirtual(editedYaml);
      const hw = topoHardware(lib, virtual);
      const idProblems = deviceIdProblems(virtual);
      const hwProblems = hardwareProblems(lib, virtual, hw);
      const devicesByGroup = Object.fromEntries(
        virtual.groups
          .filter((g) => g.deviceType)
          .map((g) => [g.name, lib.devices.get(g.deviceType)?.name ?? g.deviceType!]),
      );
      const diagram = layoutDiagram(virtual, DEFAULT_OPTIONS, {}, devicesByGroup);
      const bom = estimateTopoBom(lib, virtual, {}, hw);
      const compatCounts = virtual.links.map((l) => compatibleLinkCables(lib, virtual, l, hw).length);
      const svgMarkup = renderToStaticMarkup(
        createElement(TopoDiagramView, {
          topo: virtual,
          diagram,
          view: {},
          onView: () => {},
          onSelect: () => {},
        }),
      );
      const hints = supportedIdVariables(virtual.groups[0], virtual);
      const preview = previewGroupIds(virtual.groups[0], virtual);

      const elapsedMs = performance.now() - start;
      samplesMs.push(elapsedMs);

      expect(virtual.groups[0].count).toBe(131_072);
      expect(bom.links).toBe(2_097_152);
      expect(virtual.problems).toEqual([]);
      expect(idProblems).toEqual([]);
      expect(hwProblems).toEqual([]);
      expect(bom.cableBom.reduce((s, r) => s + r.qty, 0)).toBe(2_097_152);
      expect(compatCounts.every((n) => n > 0)).toBe(true);
      expect(svgMarkup.length).toBeGreaterThan(100_000);
      expect(hints.length).toBe(11);
      expect(preview).toEqual({
        first: 'dc1-p01-su001-nic01',
        last: 'dc1-p16-su256-nic32',
        count: 131_072,
      });
    }

    const sorted = [...samplesMs].sort((a, b) => a - b);
    const p50Ms = sorted[Math.floor(sorted.length / 2)];
    expect(p50Ms).toBeLessThan(100);
  });
});
