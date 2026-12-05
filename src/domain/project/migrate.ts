import { isFiber } from '../optics/cable-types';
import { isMultiFiber } from '../optics/connectors';
import type { CableType } from '../optics/types';
import { equalSideSlots, migrateSideKind, migrateSideSlots } from '../rack/side-elements';
import { abbrFromName, cleanAbbr } from '../design/abbr';
import { LAYOUT_SCHEMA } from '../layout/types';
import type { PortRole } from '../device/types';
import { LINK_KEYS } from '../topo/virtual';
import {
  migrateLegacyTopologyHeaderAndFields,
  pruneDiagramView,
  pruneTopoBom,
  setTopologyBom,
  topoBomsEqual,
  topologyBom,
  type DiagramView,
  type TopoBomSettings,
} from '../topo/source';
import { parseYaml, withoutComment, type YamlValue } from '../topo/yaml';
import { setYamlIn } from '../topo/yaml-edit';

/**
 * Upgrades older in-file shapes to the current model, in place on a plain-JSON copy.
 * - profile settings stored as plain mode strings -> { mode }
 * - port groups without `role` -> inferred from connector/label
 * - placement `portConfig`/`groupOptics` -> `portSettings`/`groupSettings`
 */
type Json = Record<string, unknown>;

function inferRole(g: Json): PortRole {
  const text = `${String(g.label ?? '')} ${String(g.id ?? '')}`.toLowerCase();
  const ff = String(g.formFactor ?? g.connector ?? '');
  if (/console/.test(text)) return 'console';
  if (/mgmt|bmc|management/.test(text)) return 'mgmt';
  if (/^c1[3-9]|^c2/i.test(ff)) return 'outlet';
  return 'data';
}

/** Built-in DAC "optics" became direct-attach cables: optic id -> cable id. */
const DAC_OPTIC_TO_CABLE: Record<string, string> = { 'osfp-800g-dac': 'dac-800g', 'qsfp28-100g-dac': 'dac-100g' };

/** Direct-attach reach classes: cables, never optics. */
const DIRECT_REACH: Record<string, string> = { DAC: 'copper-dac', AEC: 'aec', AOC: 'aoc' };
const directReach = (o: Json) => DIRECT_REACH[String(o.reach ?? o.media ?? '').trim().toUpperCase()] ? String(o.reach ?? o.media).trim().toUpperCase() : undefined;

/** Project optics that were really DAC / AEC / AOC: optic id -> { cable id, reach }; filled per project. */
let directOptics: Record<string, { cable: string; reach: string }> = {};

/** A port setting that pinned a DAC "optic" now sets reach DAC/AEC/AOC and the cable instead. */
function migrateDacSetting(s: Json): Json {
  const id = String(s.opticId);
  const hit = directOptics[id] ?? (DAC_OPTIC_TO_CABLE[id] ? { cable: DAC_OPTIC_TO_CABLE[id], reach: 'DAC' } : undefined);
  if (!hit) return s;
  const { opticId: _o, ...rest } = s;
  void _o;
  return { ...rest, reach: hit.reach, cableId: rest.cableId ?? hit.cable };
}

/**
 * Project optics with a direct-attach reach (DAC / AEC / AOC) move to cables: same id, both ends the module
 * plug, link speed from the optic; power per end only for active cables. Removed from the optics list.
 */
function moveDirectOptics(p: Json): Json {
  directOptics = {};
  const optics = (p.optics as Json[]) ?? [];
  const cables = [...((p.cableMedia as Json[]) ?? [])];
  const have = new Set(cables.map((c) => String(c.id)));
  const kept: Json[] = [];
  for (const o of optics) {
    const reach = directReach(o);
    if (!reach) { kept.push(o); continue; }
    const id = String(o.id);
    const plug = String(o.formFactor ?? o.connector ?? '');
    if (!have.has(id)) {
      const type = DIRECT_REACH[reach];
      cables.push({
        schema: 'dc-lab/cable@1', id, name: String(o.name ?? id), type, color: '#94a3b8',
        ends: { a: { count: 1, connector: plug }, b: { count: 1, connector: plug } }, mapping: 'straight',
        speedGbps: Number(o.speedGbps ?? 0), ...(type === 'copper-dac' ? {} : { powerWPerEnd: Number(o.powerW ?? 0) }),
        ...(o.reachM ? { maxLengthM: Number(o.reachM) } : {}),
      });
      have.add(id);
    }
    directOptics[id] = { cable: id, reach };
  }
  const variants = ((p.variants as Json[]) ?? []).map((v) => (v.target === 'optic' && directOptics[String(v.itemId)] ? { ...v, target: 'cable' } : v));
  return { ...p, optics: kept, cableMedia: cables, variants };
}

/** Renamed reach classes: 100G single-lane DR is "DR1" (LC); 2 km 2xDR4 is "2xDR4+". (PSM4 and DR4 are one type.) */
const REACH_RENAMES: Record<string, string> = { DR: 'DR1', '2xDR4-2': '2xDR4+' };
/** Merged optics: old id -> the one that replaced it (800G OSFP 2xDR4 2 km = 2xDR4+). */
const RENAMED_OPTICS: Record<string, string> = {
  'osfp-800g-2xdr4-2km': 'osfp-800g-2xdr4',
  // 800G 2xDR4 pigtail removed: settings pinned to it use the plain 2xDR4+ module.
  'osfp-800g-2xdr4-pigtail': 'osfp-800g-2xdr4', 'osfp-800g-2xdr4-pigtail-ihs': 'osfp-800g-2xdr4-ihs',
};

function toSetting(v: unknown): unknown {
  const s = migrateDacSetting((typeof v === 'string' ? { mode: v } : v) as Json) as Json;
  const r = typeof s?.reach === 'string' ? REACH_RENAMES[s.reach] : undefined;
  const o = typeof s?.opticId === 'string' ? RENAMED_OPTICS[s.opticId] : undefined;
  return r || o ? { ...s, ...(r ? { reach: r } : {}), ...(o ? { opticId: o } : {}) } : s;
}

/** Profile settings carry no cable (cables are assigned in Rack Designer). */
function toProfileSetting(v: unknown): unknown {
  const { cableId: _c, ...rest } = toSetting(v) as Json;
  void _c;
  return rest;
}

function mapValues(obj: unknown, fn: (v: unknown) => unknown): Json {
  return Object.fromEntries(Object.entries((obj as Json) ?? {}).map(([k, v]) => [k, fn(v)]));
}

function migrateGroup(g: Json): Json {
  const { connector, gender, cableGender: rawCableGender, passThrough: rawPassThrough, ...rest } = g;
  const formFactor = g.formFactor ?? connector;
  const multiFiber = isMultiFiber(String(formFactor ?? ''));
  // `gender` (briefly the port's own gender) became `cableGender` (the cable end it takes) on multi-fiber ports.
  const cableGender = multiFiber ? (rawCableGender ?? gender) : undefined;
  let passThrough = rawPassThrough;
  if (isPlainObj(rawPassThrough) && !multiFiber && 'rearCableGender' in rawPassThrough) {
    const { rearCableGender: _rg, ...ptRest } = rawPassThrough;
    void _rg;
    passThrough = ptRest;
  }
  return {
    ...rest,
    formFactor,
    role: g.role ?? inferRole(g),
    ...(cableGender ? { cableGender } : {}),
    ...(passThrough !== undefined ? { passThrough } : {}),
  };
}

/** Group fields a pass-through panel's front and rear groups share (anything else may differ). */
const SAME_ON_BOTH_FACES = ['count', 'rows', 'formFactor', 'role', 'lanes', 'speedGbps', 'holes', 'fill', 'bottomUp', 'subPorts', 'firstNumber', 'portNumbers', 'connectorsPerPort', 'connectorLayout', 'faceRow'];

/**
 * Patch panels used to store their rear groups as copies of the front ones (`fm1` / `rm1`). Each front group with a
 * matching rear group (same grid and numbering, in order) becomes ONE pass-through group: the rear is derived from
 * it, keeping the rear group's id, label and cable gender, so cable refs (`rm1/3`) stay valid.
 */
export function mergePassThroughGroups(d: Json): Json {
  if (d.category !== 'patch-panel') return d;
  const ports = (d.ports as Json[]) ?? [];
  if (ports.some((g) => g.passThrough)) return d;
  const front = ports.filter((g) => g.face !== 'rear');
  const rear = ports.filter((g) => g.face === 'rear');
  if (!front.length || front.length !== rear.length) return d;
  const same = (a: Json, b: Json) => SAME_ON_BOTH_FACES.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
  if (!front.every((f, i) => same(f, rear[i]))) return d;
  const merged = front.map((f, i) => {
    const r = rear[i];
    return { ...f, passThrough: { rearId: String(r.id), ...(r.label !== f.label ? { rearLabel: r.label } : {}), ...(r.cableGender !== f.cableGender ? { rearCableGender: r.cableGender } : {}) } };
  });
  return { ...d, ports: merged };
}

export function migrateDevice(d0: Json): Json {
  // Variable height (`resizable`) became Repeatable; side-only, facility, and 0U devices cannot stack copies.
  const { resizable, ...d } = d0;
  if (resizable !== undefined && d.repeatable === undefined) d.repeatable = resizable;
  const rawUnits = isPlainObj(d.height) ? Number(d.height.units) : NaN;
  if (d.category === 'sidepod-patch-panel' || d.category === 'dc-pdu' || (Number.isFinite(rawUnits) && rawUnits <= 0)) {
    delete d.repeatable;
  }
  // Derived pass-through twins are never stored (an older save may have written them).
  const ports = ((mergePassThroughGroups({ ...d, ports: ((d.ports as Json[]) ?? []).filter((g) => !g.passThroughOf) }).ports as Json[]) ?? []).map(migrateGroup);
  const breakoutProfiles = ((d.breakoutProfiles as Json[]) ?? []).map((p) => ({
    ...p,
    groupDefaults: mapValues(p.groupDefaults, toProfileSetting),
    overrides: mapValues(p.overrides, toProfileSetting),
  }));
  const out = { ...d, ports, breakoutProfiles } as Json;
  // Every device has a default breakout profile.
  const def = out.defaultProfileId as string | undefined;
  const ids = breakoutProfiles.map((p) => (p as Json).id);
  if (def && ids.includes(def)) return out;
  // Appended so existing profiles keep their positions.
  return { ...out, defaultProfileId: 'default', breakoutProfiles: ids.includes('default') ? breakoutProfiles : [...breakoutProfiles, { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }] };
}

export function migratePlacement(p0: Json): Json {
  // Filler height (`units`, of 1-unit items) became a repeat count.
  const { units, ...p } = p0;
  if (units !== undefined && p.repeat === undefined && Number(units) > 1) p.repeat = units;
  if (p.portSettings && p.groupSettings) {
    return { ...p, portSettings: mapValues(p.portSettings, toSetting), groupSettings: mapValues(p.groupSettings, toSetting) };
  }
  const portSettings = mapValues(p.portConfig, (v) => {
    const c = v as Json;
    return migrateDacSetting(Object.fromEntries(Object.entries({ mode: c.breakout, opticId: c.opticId }).filter(([, x]) => x !== undefined)));
  });
  const groupSettings = mapValues(p.groupOptics, (v) => migrateDacSetting({ opticId: v }));
  const { portConfig: _a, groupOptics: _b, ...rest } = p;
  void _a; void _b;
  return { ...rest, portSettings, groupSettings };
}

/**
 * Old `sidePods: { left, right }` slot counts -> one sidepod element per side holding those slots. Side element slot
 * counts (`slots: n`, n equal divisions of the rack height, slot 1 at the top) -> the slot list, so slot numbers used
 * by placements keep their position.
 */
export function migrateRack(r0: Json): Json {
  // Footprint tiles are computed from the dimensions now; a stored value is dropped.
  const { footprintTiles: _f, ...r } = r0;
  void _f;
  // Same floor as `normalizeRack`: whole units, at least 1.
  const rawUnits = Number(r.units);
  const units = Number.isFinite(rawUnits) ? Math.max(1, Math.round(rawUnits)) : 1;
  // Side element `kind` -> what it accepts, which faces it is open to, inside the enclosure or not.
  if (Array.isArray(r.sideElements)) {
    return { ...r, sideElements: (r.sideElements as Json[]).map((e) => migrateSideSlots(migrateSideKind(e), units)) };
  }
  const pods = (r.sidePods as { left?: number; right?: number }) ?? {};
  const sideElements = (['left', 'right'] as const)
    .filter((side) => (pods[side] ?? 0) > 0)
    .map((side) => ({
      id: `sidepod-${side}`, name: `Sidepod ${side === 'left' ? 'L' : 'R'}`, faces: 'both', side,
      widthMm: 100, depthMm: Number(r.depthMm ?? 1200), slots: equalSideSlots(Number(pods[side]), units), weightKg: 0,
    }));
  const { sidePods: _s, ...rest } = r;
  void _s;
  return { ...rest, sideElements };
}

/** Old side mounts `{ side, slot }` -> `{ elementId: "sidepod-<side>", slot }`; side mounts never carry `repeat`. */
function migrateSideMount(p: Json): Json {
  const m = p.mount as Json | undefined;
  if (m?.kind !== 'side') return p;
  const { repeat: _repeat, ...rest } = p;
  void _repeat;
  return m.elementId ? rest : { ...rest, mount: { kind: 'side', elementId: `sidepod-${String(m.side)}`, slot: m.slot } };
}

/** Optic `connector`/`media` -> `formFactor`/`reach` (+ fiber connector guessed from the reach). */
/** Project optics with a renamed reach class (100G DR -> DR1, 2xDR4-2 -> 2xDR4+). */
function renameOpticReach(o: Json): Json {
  const r = typeof o.reach === 'string' && (Number(o.speedGbps) === 100 || o.reach === '2xDR4-2') ? REACH_RENAMES[o.reach] : undefined;
  return r ? { ...o, reach: r } : o;
}

export function migrateOptic(o: Json): Json {
  if (o.formFactor) return renameOpticReach(o.packaging ? o : { ...o, packaging: 'module' });
  const { connector, media, ...rest } = o;
  const reach = String(media ?? '');
  const fiber = /SR|DR|PSM/i.test(reach) ? 'MPO-12' : /FR|LR|ER/i.test(reach) ? 'LC' : '';
  const n = /^(\d+)x/i.exec(reach)?.[1];
  return { ...rest, packaging: 'module', formFactor: connector, reach, fiberConnector: n && fiber ? `${n}x ${fiber}` : fiber };
}

/**
 * Old layouts had horizontal rows (`frontFacing` north/south). Rotate the whole plan 90° so rows run
 * north–south: (x, y) -> (y, x), rectangles swap width/depth, room swaps dimensions.
 */
function rotateLayout(l: Json): Json {
  const rows = (l.rows as Json[]) ?? [];
  const horizontal = rows.some((r) => r.frontFacing === 'north' || r.frontFacing === 'south');
  if (!horizontal) return l;
  const swapRect = (r: Json) => ({ ...r, x: r.y, y: r.x, widthMm: r.depthMm, depthMm: r.widthMm });
  const room = l.room as Json | undefined;
  return {
    ...l,
    room: room && { widthMm: room.depthMm, depthMm: room.widthMm },
    rows: rows.map((r) => ({ ...r, x: r.y, y: r.x, frontFacing: r.frontFacing === 'north' ? 'west' : 'east' })),
    aisles: ((l.aisles as Json[]) ?? []).map(swapRect),
    trays: ((l.trays as Json[]) ?? []).map(swapRect),
  };
}

/**
 * Free-positioned rows/aisles/trays -> rack area + west-to-east sequence; trays attach to the aisle
 * nearest their centre. The rack area is the bounding box of the old rows and aisles.
 */
function sequenceLayout(l: Json): Json {
  if (Array.isArray(l.sequence)) return l;
  const num = (v: unknown) => Number(v ?? 0);
  const rows = (l.rows as Json[]) ?? [];
  const aisles = (l.aisles as Json[]) ?? [];
  const rowRect = (r: Json) => ({ x: num(r.x), y: num(r.y), w: num(r.tileDepthMm ?? 1200), d: num(r.tileCount ?? 20) * num(r.tileWidthMm ?? 600) });
  const aisleRect = (a: Json) => ({ x: num(a.x), y: num(a.y), w: num(a.widthMm ?? 1200), d: num(a.depthMm) });
  const rects = [...rows.map(rowRect), ...aisles.map(aisleRect)];
  const room = (l.room as Json | undefined) ?? { widthMm: 20000, depthMm: 16000 };
  const whitespace = rects.length
    ? (() => {
      const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y));
      return { x, y, widthMm: Math.max(...rects.map((r) => r.x + r.w)) - x, depthMm: Math.max(...rects.map((r) => r.y + r.d)) - y };
    })()
    : { x: 3000, y: 2000, widthMm: Math.max(1000, num(room.widthMm) - 6000), depthMm: Math.max(1000, num(room.depthMm) - 4000) };
  const sequence = [...rows.map((r) => ({ id: r.id, x: num(r.x) })), ...aisles.map((a) => ({ id: a.id, x: num(a.x) }))]
    .sort((a, b) => a.x - b.x).map((e) => e.id);
  const aisleCenter = (a: Json) => num(a.x) + num(a.widthMm) / 2;
  return {
    ...l,
    whitespace,
    facilities: l.facilities ?? [],
    sequence,
    rows: rows.map((row) => {
      const r = { ...row };
      delete r.x;
      delete r.y;
      return r;
    }),
    aisles: aisles.map((a) => ({ id: a.id, kind: a.kind, widthMm: num(a.widthMm ?? 1200) })),
    trays: ((l.trays as Json[]) ?? []).map((t) => {
      const c = num(t.x) + num(t.widthMm) / 2;
      const near = [...aisles].sort((a, b) => Math.abs(aisleCenter(a) - c) - Math.abs(aisleCenter(b) - c))[0];
      return { id: t.id, kind: t.kind, overId: near?.id ?? '', widthMm: Math.min(num(t.widthMm ?? 600), num(near?.widthMm ?? 600)) };
    }).filter((t) => t.overId),
  };
}

function normalizeLegacyTrays(rawTrays: Json[] | undefined): Json[] {
  return (rawTrays ?? []).map((raw) => {
    if (raw.aisleId === undefined) return raw;
    const { aisleId, ...t } = raw;
    return { ...t, overId: t.overId ?? aisleId };
  });
}

function normalizeLegacyFacilities(rawFacilities: Json[] | undefined, feeds: Json[]): Json[] {
  return (rawFacilities ?? []).map((f) => {
    if (!feeds.length) return f;
    const rows = feeds.filter((x) => x.facilityId === f.id).map((x) => x.rowId as string);
    if (!rows.length) return f;
    const rowIds = [...new Set([...((f.rowIds as string[] | undefined) ?? []), ...rows])];
    return rowIds.length ? { ...f, rowIds } : f;
  });
}

export function migrateLayout(l: Json): Json {
  if (Array.isArray(l.colos)) {
    const colos = (l.colos as Json[]).map((c) => {
      const feeds = (c.feeds as Json[] | undefined) ?? [];
      const rc = { ...c };
      delete rc.feeds;
      return {
        ...rc,
        room: (c.room as Json | undefined) ?? { widthMm: 20000, depthMm: 16000 },
        whitespace: (c.whitespace as Json | undefined) ?? { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
        facilities: normalizeLegacyFacilities(c.facilities as Json[] | undefined, feeds),
        rows: (c.rows as Json[] | undefined) ?? [],
        aisles: (c.aisles as Json[] | undefined) ?? [],
        sequence: (c.sequence as string[] | undefined) ?? [],
        trays: normalizeLegacyTrays(c.trays as Json[] | undefined),
        doors: (c.doors as Json[] | undefined) ?? [],
      };
    });
    return {
      ...(l.schema === undefined ? { schema: LAYOUT_SCHEMA } : {}),
      ...l,
      schema: LAYOUT_SCHEMA,
      colos,
      assignments: (l.assignments as Json[] | undefined) ?? [],
    };
  }

  const out = sequenceLayout(rotateLayout(l));
  // Old per-row kW feeds become the PDU's row list; the kW is now computed.
  const feeds = (out.feeds as Json[] | undefined) ?? [];
  const facilities = normalizeLegacyFacilities(out.facilities as Json[] | undefined, feeds);
  // Trays over an aisle (`aisleId`) became trays over any band (`overId`).
  const trays = normalizeLegacyTrays(out.trays as Json[] | undefined);
  const doors = (out.doors as Json[] | undefined) ?? [];

  const {
    schema: _schema,
    feeds: _feeds,
    room,
    whitespace,
    facilities: _facilities,
    rows,
    aisles,
    sequence,
    trays: _trays,
    doors: _doors,
    assignments,
    viewRotation,
    crossCables,
    bomItems,
    bomSiAdjustable,
    ...rest
  } = out;
  void _schema; void _feeds; void _facilities; void _trays; void _doors;

  const colo: Json = {
    id: 'colo-1',
    name: 'C01',
    x: 0,
    y: 0,
    room: (room as Json | undefined) ?? { widthMm: 20000, depthMm: 16000 },
    whitespace: (whitespace as Json | undefined) ?? { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
    facilities,
    rows: (rows as Json[] | undefined) ?? [],
    aisles: (aisles as Json[] | undefined) ?? [],
    sequence: (sequence as string[] | undefined) ?? [],
    trays,
    doors,
  };

  return {
    schema: LAYOUT_SCHEMA,
    ...rest,
    colos: [colo],
    assignments: (assignments as Json[] | undefined) ?? [],
    ...(viewRotation !== undefined ? { viewRotation } : {}),
    ...(crossCables !== undefined ? { crossCables } : {}),
    ...(bomItems !== undefined ? { bomItems } : {}),
    ...(bomSiAdjustable !== undefined ? { bomSiAdjustable } : {}),
  };
}

/** Removed form factor "QSFP-DD800" -> "QSFP-DD" (an 800G QSFP-DD cage); old built-in device id renamed. */
const RENAMED_FORM_FACTORS: Record<string, string> = { 'QSFP-DD800': 'QSFP-DD' };
const RENAMED_IDS: Record<string, string> = {
  'switch-32x800g-qsfpdd800': 'switch-32x800g-qsfpdd',
  // Network racks are 600 mm wide.
  'network-48ru-800': 'network-48ru-600',
  // 800G OSFP 2xDR4 and its 2 km version are one module (2xDR4+).
  'osfp-800g-2xdr4-2km': 'osfp-800g-2xdr4',
  // 1RU liquid-cooled GPU compute tray renamed when 4x400G and 4x800G generations were added.
  'gpu-tray-1ru-lc': 'gpu-tray-1ru-lc-4x1600g',
};
const own = <V>(map: Record<string, V>, key: string): V | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const renameFf = (x: Json): Json => {
  const ff = own(RENAMED_FORM_FACTORS, String(x.formFactor));
  if (!ff) return x;
  return { ...x, formFactor: ff, ...(x.label === x.formFactor ? { label: ff } : {}) };
};
/** Fixed-size built-in fillers became one size-adjustable item each: old id -> [new id, units]. */
const SIZED_FILLERS: Record<string, [string, number]> = {
  'blanking-panel-1ru': ['blanking-panel', 1], 'blanking-panel-2ru': ['blanking-panel', 2], 'blanking-panel-1ou': ['blanking-panel', 1],
  'brush-panel-1ru': ['brush-panel', 1], 'brush-panel-2ru': ['brush-panel', 2], 'brush-panel-1ou': ['brush-panel', 1],
  'reserved-1ru': ['reserved', 1], 'reserved-2ru': ['reserved', 2], 'reserved-4ru': ['reserved', 4], 'reserved-1ou': ['reserved', 1],
  'stiffener-1ou': ['stiffener', 1],
};
/** Network racks lost their sidepods; designs using a sidepod move to the "(w/ Sidepods)" template. */
const NETWORK_WITH_SIDEPODS: Record<string, string> = {
  'network-42ru-600': 'network-42ru-600-sidepods', 'network-48ru-600': 'network-48ru-600-sidepods',
};
function sidepodTemplate(d: Json): Json {
  const to = own(NETWORK_WITH_SIDEPODS, String(d.templateId));
  const usesPod = ((d.placements as Json[]) ?? []).some((p) => {
    const m = p.mount as Json | undefined;
    // Pre-element side mounts ({ side }) were sidepods.
    return m?.kind === 'side' && (!m.elementId || /^sidepod/.test(String(m.elementId)));
  });
  return to && usesPod ? { ...d, templateId: to } : d;
}
const renameId = (id: unknown) => own(RENAMED_IDS, String(id)) ?? own(SIZED_FILLERS, String(id))?.[0] ?? id;
const renameGenericId = (id: unknown) => {
  const s = String(id);
  if (!s.endsWith('--generic')) return renameId(id);
  const base = s.slice(0, -'--generic'.length);
  const next = own(RENAMED_IDS, base) ?? own(SIZED_FILLERS, base)?.[0];
  return next ? `${next}--generic` : id;
};
function renameMapKeys<V>(
  obj: unknown,
  keyFn: (k: string) => string,
  merge?: (prev: V, next: V) => V,
): Record<string, V> {
  const entries = Object.entries((obj as Record<string, V>) ?? {});
  const out: Record<string, V> = {};
  // Apply renamed keys first so an already-current key wins on collision.
  for (const [k, v] of entries) {
    const nk = keyFn(k);
    if (nk !== k) out[nk] = Object.hasOwn(out, nk) && merge ? merge(out[nk], v) : v;
  }
  for (const [k, v] of entries) {
    const nk = keyFn(k);
    if (nk === k) out[nk] = Object.hasOwn(out, nk) && merge ? merge(out[nk], v) : v;
  }
  return out;
}
function renameBomItemsMap(bomItems: unknown): Record<string, string> {
  const mapped = renameMapKeys<unknown>(bomItems, (k) => String(renameId(k)));
  return Object.fromEntries(
    Object.entries(mapped).map(([k, v]) => [k, String(v).endsWith('--generic') ? String(renameGenericId(v)) : String(v)]),
  );
}
/** Placement of a removed fixed-size filler -> the size-adjustable item with that height. */
const renamePlacement = (x: Json): Json => {
  const withVariant = x.variantId !== undefined ? { ...x, variantId: renameGenericId(x.variantId) } : x;
  const sized = own(SIZED_FILLERS, String(x.deviceId));
  return sized
    ? { ...withVariant, deviceId: sized[0], units: x.units ?? sized[1] }
    : { ...withVariant, deviceId: renameId(x.deviceId) };
};

function migrateRenames(p: Json): Json {
  const props = renameMapKeys<Json>(
    p.builtinProperties,
    (k) => String(renameGenericId(k)),
    (a, b) => ({ ...(a ?? {}), ...(b ?? {}) }),
  );
  const migratedVariants: Json[] = [];
  const variantById = new Map<string, number>();
  for (const v0 of ((p.variants as Json[]) ?? [])) {
    const renamed = String(v0.id).endsWith('--generic') && renameGenericId(v0.id) !== v0.id;
    const v: Json = {
      ...v0,
      id: String(v0.id).endsWith('--generic') ? renameGenericId(v0.id) : v0.id,
      itemId: renameId(v0.itemId),
    };
    const key = String(v.id);
    const existingIdx = variantById.get(key);
    if (existingIdx === undefined) {
      variantById.set(key, migratedVariants.length);
      migratedVariants.push(v);
    } else if (!renamed) {
      const prev = migratedVariants[existingIdx];
      migratedVariants[existingIdx] = {
        ...prev,
        ...v,
        ...(prev.properties || v.properties ? { properties: { ...(prev.properties as Json), ...(v.properties as Json) } } : {}),
      };
    }
  }
  return {
    ...p,
    devices: ((p.devices as Json[]) ?? []).map((d) => ({ ...d, ports: ((d.ports as Json[]) ?? []).map(renameFf) })),
    optics: ((p.optics as Json[]) ?? []).map(renameFf),
    rackDesigns: ((p.rackDesigns as Json[]) ?? []).map((d) => ({
      ...d,
      templateId: renameId(d.templateId),
      placements: ((d.placements as Json[]) ?? []).map(renamePlacement),
      ...(d.bomItems ? { bomItems: renameBomItemsMap(d.bomItems) } : {}),
      ...(d.bomSiAdjustable
        ? { bomSiAdjustable: renameMapKeys<boolean>(d.bomSiAdjustable, (k) => String(renameId(k)), (a, b) => Boolean(a || b)) }
        : {}),
    })),
    hiddenBuiltins: [...new Set(((p.hiddenBuiltins as unknown[]) ?? []).map(renameGenericId))],
    variants: migratedVariants,
    builtinProperties: props,
  };
}

/** Old cable `{ connector, breakout? }` -> `{ ends: { a, b }, mapping }`, plus normalizing non-fiber mapping and non-multi-fiber gender. */
export function migrateCable(c: Json): Json {
  const fiber = typeof c.type === 'string' && isFiber(c.type as CableType);
  const cleanEnd = (raw: unknown): Json => {
    const e = isPlainObj(raw) ? { ...raw } : {};
    if (!fiber) {
      delete e.fibers;
      delete e.gender;
    } else if (!isMultiFiber(String(e.connector ?? ''))) {
      delete e.gender;
    }
    return e;
  };
  if (c.ends) {
    const ends = isPlainObj(c.ends) ? c.ends : {};
    const out: Json = {
      ...c,
      mapping: fiber ? (c.mapping ?? 'straight') : 'straight',
      ends: { a: cleanEnd(ends.a), b: cleanEnd(ends.b) },
    };
    if (!fiber) {
      delete out.fiberCount;
      delete out.polarity;
    }
    return out;
  }
  const { connector, breakout, ...rest } = c;
  const bo = breakout as Json | undefined;
  const conn = String(connector ?? '');
  const fibers = fiber && c.fiberCount !== undefined ? Number(c.fiberCount) : undefined;
  const a = cleanEnd({ count: 1, connector: conn, ...(fibers ? { fibers } : {}) });
  const b = cleanEnd(
    bo
      ? { count: Number(bo.count ?? 1), connector: String(bo.connector ?? conn), ...(fibers ? { fibers: Math.floor(fibers / Number(bo.count ?? 1)) } : {}) }
      : { ...a },
  );
  const out: Json = { ...rest, ends: { a, b }, mapping: 'straight' };
  if (!fiber) {
    delete out.fiberCount;
    delete out.polarity;
  }
  return out;
}

/**
 * Vendor, model and custom property values moved from item types to items: each project device /
 * optic / cable that carried them gets its generic item `<id>--generic` with those values.
 */
function migrateVariants(p: Json): Json {
  const variants = [...((p.variants as Json[]) ?? [])];
  const have = new Set(variants.map((v) => v.id));
  const strip = (list: Json[] | undefined, target: string) => (list ?? []).map((item) => {
    const {
      vendor,
      model,
      properties,
      variants: _embeddedVariants,
      propertyDefs: _embeddedPropertyDefs,
      ...rest
    } = item;
    void _embeddedVariants;
    void _embeddedPropertyDefs;
    const gid = `${String(item.id)}--generic`;
    if ((vendor || model || properties) && !have.has(gid)) {
      const hasVendorOrModel = Boolean(vendor || model);
      const effVendor = hasVendorOrModel ? String(vendor ?? '') : 'Generic';
      const effModel = hasVendorOrModel ? String(model ?? '') : String(item.name ?? item.id);
      variants.push({
        id: gid,
        name: String(model || item.name || item.id),
        target,
        itemId: item.id,
        vendor: effVendor,
        model: effModel,
        ...(properties ? { properties } : {}),
      });
      have.add(gid);
    } else if (properties && have.has(gid)) {
      const idx = variants.findIndex((v) => v.id === gid);
      if (idx >= 0) {
        const prev = variants[idx]!;
        variants[idx] = {
          ...prev,
          properties: { ...(properties as Json), ...((prev.properties as Json) ?? {}) },
        };
      }
    }
    return rest;
  });
  return {
    ...p,
    devices: strip(p.devices as Json[], 'device'),
    racks: strip(p.racks as Json[], 'rack'),
    optics: strip(p.optics as Json[], 'optic'),
    cableMedia: strip(p.cableMedia as Json[], 'cable'),
    variants,
  };
}

/**
 * Items moved from the design to the BOM: a placement's `variantId` and an item's `isDefault` became the design's
 * BOM picks (`bomItems`, keyed by item type). A placement pick wins over a default; the most used one per type.
 */
function migrateBomItems(p: Json): Json {
  const variants = (p.variants as Json[]) ?? [];
  const defaults = variants.filter((v) => v.isDefault).map((v) => [String(v.itemId), String(v.id)] as const);
  return {
    ...p,
    variants: variants.map(({ isDefault: _d, ...v }) => { void _d; return v; }),
    rackDesigns: ((p.rackDesigns as Json[]) ?? []).map((d) => {
      const picks: Record<string, string> = { ...Object.fromEntries(defaults), ...(d.bomItems as Record<string, string> | undefined) };
      const votes = new Map<string, Map<string, number>>();
      for (const pl of (d.placements as Json[]) ?? []) {
        if (!pl.variantId) continue;
        const m = votes.get(String(pl.deviceId)) ?? new Map<string, number>();
        m.set(String(pl.variantId), (m.get(String(pl.variantId)) ?? 0) + 1);
        votes.set(String(pl.deviceId), m);
      }
      for (const [type, m] of votes) picks[type] = [...m].sort((a, b) => b[1] - a[1])[0][0];
      return {
        ...d,
        placements: ((d.placements as Json[]) ?? []).map(({ variantId: _v, ...pl }) => { void _v; return pl; }),
        ...(Object.keys(picks).length ? { bomItems: picks } : {}),
      };
    }),
  };
}

const isPlainObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function migrateTopologySource(source: string): string {
  try {
    const doc = parseYaml(source);
    if (isPlainObj(doc)) {
      let out = source;
      const poolCableByRef = new Map<string, string>();
      const groups = doc.device_set_groups;
      if (isPlainObj(groups)) {
        for (const [name, g] of Object.entries(groups)) {
          if (!isPlainObj(g)) continue;
          const dt = g.device_type;
          const next = typeof dt === 'string' ? own(RENAMED_IDS, dt) : undefined;
          if (next) out = setYamlIn(out, ['device_set_groups', name, 'device_type'], next);
          if (isPlainObj(g.ports)) {
            for (const [poolName, rawPool] of Object.entries(g.ports)) {
              if (!isPlainObj(rawPool) || !('cable' in rawPool)) continue;
              if (rawPool.cable !== undefined && rawPool.cable !== null && String(rawPool.cable).trim()) {
                poolCableByRef.set(`${name}\u0000${poolName}`, String(renameId(rawPool.cable)));
              }
              const restKeys = Object.keys(rawPool).filter((k) => k !== 'cable');
              if (restKeys.length === 1 && restKeys[0] === 'ports' && rawPool.ports !== undefined) {
                out = setYamlIn(out, ['device_set_groups', name, 'ports', poolName], rawPool.ports as YamlValue);
              } else {
                out = setYamlIn(out, ['device_set_groups', name, 'ports', poolName, 'cable'], undefined);
              }
            }
          }
        }
      }
      if (poolCableByRef.size > 0 && Array.isArray(doc.topo)) {
        for (const [i, linkItem] of doc.topo.entries()) {
          if (!isPlainObj(linkItem)) continue;
          if (typeof linkItem.cable === 'string' && linkItem.cable.trim()) continue;
          const fromEnd = isPlainObj(linkItem.from) ? linkItem.from : undefined;
          const toEnd = isPlainObj(linkItem.to) ? linkItem.to : undefined;
          const fromCable = fromEnd ? poolCableByRef.get(`${String(fromEnd.group ?? '')}\u0000${String(fromEnd.ports ?? '')}`) : undefined;
          const toCable = toEnd ? poolCableByRef.get(`${String(toEnd.group ?? '')}\u0000${String(toEnd.ports ?? '')}`) : undefined;
          const cable = fromCable && toCable ? (fromCable === toCable ? fromCable : undefined) : (fromCable ?? toCable);
          if (cable) {
            out = setYamlIn(out, ['topo', i, 'cable'], cable, { order: LINK_KEYS });
          }
        }
      }
      return out;
    }
    return source;
  } catch {
    return source
      .split('\n')
      .map((line) => {
        const code = withoutComment(line);
        const comment = line.slice(code.length);
        const updated = code.replace(
          /((?:^|[{,\s])(?:['"]?device_type['"]?)\s*:\s*)(['"]?)([A-Za-z0-9-]+)\2(?=\s*(?:[,}\]\r]|$))/g,
          (m, prefix: string, quote: string, id: string) => {
            const next = own(RENAMED_IDS, id);
            return next ? `${prefix}${quote}${next}${quote}` : m;
          },
        );
        return updated + comment;
      })
      .join('\n');
  }
}

/**
 * Topologies: migrates legacy YAML headers (`topology: X` -> `name: X`, `version: 1` -> `schema: dc-lab/topology@1`),
 * pool-level `cable` definitions, and legacy `Topology` object fields (`name`, `view`, `bom`) into `source`,
 * returning `{ id, source }`.
 */
function migrateTopology(t: Json): Json {
  const rawSource = typeof t.source === 'string' ? migrateTopologySource(t.source) : '';
  const hasLegacyEnvelope =
    Object.hasOwn(t, 'schema') ||
    Object.hasOwn(t, 'name') ||
    Object.hasOwn(t, 'view') ||
    Object.hasOwn(t, 'bom');
  const legacyName = typeof t.name === 'string' ? t.name : undefined;
  const legacyView = isPlainObj(t.view) ? pruneDiagramView(t.view as DiagramView) : undefined;
  let legacyBom: TopoBomSettings | undefined;
  if (isPlainObj(t.bom)) {
    const rawItems = isPlainObj(t.bom.items) ? renameBomItemsMap(t.bom.items) : undefined;
    legacyBom = rawItems ? pruneTopoBom({ items: rawItems }) : undefined;
  }
  let nextSource = migrateLegacyTopologyHeaderAndFields(rawSource, {
    hasLegacyEnvelope,
    name: legacyName,
    view: legacyView,
    bom: legacyBom,
  });
  if (!isPlainObj(t.bom)) {
    const existingBom = topologyBom(nextSource);
    if (existingBom?.items) {
      const nextBom = pruneTopoBom({ items: renameBomItemsMap(existingBom.items) });
      if (!topoBomsEqual(existingBom, nextBom)) {
        nextSource = setTopologyBom(nextSource, nextBom);
      }
    }
  }
  const out: Json = { id: String(t.id ?? ''), source: nextSource };
  for (const sym of Object.getOwnPropertySymbols(t)) {
    (out as Record<symbol, unknown>)[sym] = (t as Record<symbol, unknown>)[sym];
  }
  return out;
}

export function migrateProjectJson(raw: Json): Json {
  const p = migrateBomItems(moveDirectOptics(migrateVariants(migrateRenames(raw))));
  return {
    ...p,
    ...(Array.isArray(p.topologies) ? { topologies: (p.topologies as Json[]).map(migrateTopology) } : {}),
    cableMedia: ((p.cableMedia as Json[]) ?? []).map(migrateCable),
    layouts: ((p.layouts as Json[]) ?? []).map(migrateLayout),
    optics: ((p.optics as Json[]) ?? []).map(migrateOptic),
    devices: ((p.devices as Json[]) ?? []).map(migrateDevice),
    racks: ((p.racks as Json[]) ?? []).map(migrateRack),
    rackDesigns: ((p.rackDesigns as Json[]) ?? []).map(sidepodTemplate).map((d) => ({
      ...d,
      // Designs from before abbreviations get one derived from their name.
      abbr: cleanAbbr(String(d.abbr ?? '')) || abbrFromName(String(d.name ?? '')),
      placements: ((d.placements as Json[]) ?? []).map(migratePlacement).map(migrateSideMount),
      cables: ((d.cables as Json[]) ?? []).map((c) => ({
        route: 'left', ...c,
        from: Array.isArray(c.from) ? c.from : c.from ? [c.from] : [],
        to: Array.isArray(c.to) ? c.to : c.to ? [c.to] : [],
      })),
    })),
    hiddenBuiltins: p.hiddenBuiltins ?? [],
    // Profile edits on built-in devices: same setting migrations as device profiles.
    builtinProfiles: Object.fromEntries(Object.entries(renameMapKeys<Json>(p.builtinProfiles, (id) => String(renameId(id)))).map(([id, bp]) => [id, {
      ...(bp as Json),
      breakoutProfiles: (((bp as Json).breakoutProfiles as Json[]) ?? []).map((x) => ({
        ...x, groupDefaults: mapValues(x.groupDefaults, toProfileSetting), overrides: mapValues(x.overrides, toProfileSetting),
      })),
    }])),
  };
}
