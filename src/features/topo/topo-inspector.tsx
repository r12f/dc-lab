import { Fragment, memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Library } from '../../domain/library/library';
import { parseInlineYaml, type YamlValue } from '../../domain/topo/yaml';
import { flowYaml, type EditOptions, type YamlPath } from '../../domain/topo/yaml-edit';
import { deleteGroup, deleteLink, linksOfGroup, renameGroup, renamePartition, renamePool, setDcField, setDcId, setGroupField, setLinkField, topoDoc } from '../../domain/topo/edit';
import { createGroupIdPreviewer, DEFAULT_ID_FORMAT, supportedIdVariables } from '../../domain/topo/devices';
import { compatibleLinkCables, isItRackDesign, isLaserSourceOptic, isTopoGroupDevice, poolCageGroups, type GroupHardware } from '../../domain/topo/hardware';
import { isEnginePort, opticFitsCage } from '../../domain/ports/optic-match';
import { categoryPickerLabel, DEVICE_CATEGORIES } from '../../domain/device/categories';
import type { DeviceCategory } from '../../domain/device/types';
import { isUnmountedPlacement, unitSystemProblem } from '../../domain/design/placement';
import { repeatCount } from '../../domain/design/sizing';
import type { RackDesign } from '../../domain/design/types';
import type { VirtualTopo } from '../../domain/topo/virtual';
import { Button } from '../../ui/button';
import { Field, Section } from '../../ui/fields';

/** What the panel edits: a device set group (by name) or a link spec (by its index in the file's `topo` list). */
export type TopoSelection = { kind: 'group'; name: string } | { kind: 'link'; index: number };

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
/** A value as the panel shows it: scalars as written, collections inline (`[a, b]`). */
const text = (v: YamlValue | undefined) => (v === undefined || v === null ? '' : typeof v === 'object' ? flowYaml(v) : String(v));
/** A group, pool or partition name the file can use as a plain key. */
const NAME = /^[A-Za-z_][\w-]*$/;
/** A pool as typed: `[a, b]` is a list of entries (slots), anything else one pattern. */
const poolValue = (s: string): YamlValue | undefined => {
  const t = s.trim();
  if (!t) return undefined;
  if (!t.startsWith('[')) return t;
  try { const v = parseInlineYaml(t); return Array.isArray(v) ? v : undefined; } catch { return undefined; }
};
/** `1: 54, 2: 18` <-> { "1": 54, "2": 18 }. */
const sizesText = (o: Obj) => Object.entries(o).map(([k, v]) => `${k}: ${text(v)}`).join(', ');
/** A derived set size; an uneven split (a problem) shows its fraction. */
const sizeText = (n: number | undefined) => (!n ? '' : Number.isInteger(n) ? String(n) : n.toFixed(2));
const parseSizes = (s: string): Obj | undefined => {
  const out: Obj = {};
  for (const part of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([^:]+):\s*(\d+)$/.exec(part);
    if (!m) return undefined;
    out[m[1].trim()] = Number(m[2]);
  }
  return Object.keys(out).length ? out : undefined;
};

function parseOptionalPositiveInt(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

function acceptOptionalPositiveInt(raw: string): boolean {
  return raw.trim() === '' || parseOptionalPositiveInt(raw) !== undefined;
}

function parseOptionalPositiveNumber(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function acceptOptionalPositiveNumber(raw: string): boolean {
  return raw.trim() === '' || parseOptionalPositiveNumber(raw) !== undefined;
}

/** Derived hall totals note for `DcSpecPanel` when `dc` dimensions and/or power are configured. */
export function formatDcSpecSummary(dc: VirtualTopo['dc']): string | undefined {
  if (!dc) return undefined;
  const { rowBlocks, rowsPerBlock, tilesPerRow, rowPowerKw } = dc;
  const totalRows =
    rowBlocks !== undefined && rowsPerBlock !== undefined ? rowBlocks * rowsPerBlock : undefined;
  const parts: string[] = [];
  if (totalRows !== undefined) {
    parts.push(`${totalRows.toLocaleString('en-US')} ${totalRows === 1 ? 'row' : 'rows'}`);
    if (tilesPerRow !== undefined) {
      const totalTiles = totalRows * tilesPerRow;
      parts.push(`${totalTiles.toLocaleString('en-US')} rack ${totalTiles === 1 ? 'tile' : 'tiles'}`);
    }
    if (rowPowerKw !== undefined) {
      const totalKw = totalRows * rowPowerKw;
      const kwText = Number.isInteger(totalKw)
        ? totalKw.toLocaleString('en-US')
        : totalKw.toLocaleString('en-US', { maximumFractionDigits: 2 });
      parts.push(`${kwText} kW hall power budget`);
    }
  } else {
    if (rowBlocks !== undefined) {
      parts.push(`${rowBlocks.toLocaleString('en-US')} ${rowBlocks === 1 ? 'row block' : 'row blocks'}`);
    }
    if (rowsPerBlock !== undefined) {
      parts.push(`${rowsPerBlock.toLocaleString('en-US')} rows/block`);
    }
    if (tilesPerRow !== undefined) {
      parts.push(`${tilesPerRow.toLocaleString('en-US')} tiles/row`);
    }
    if (rowPowerKw !== undefined) {
      parts.push(`${rowPowerKw} kW/row`);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

interface DraftProps {
  value: string;
  label: string;
  /** Called with the text when it changed and `accept` takes it; otherwise the field shows the value again. */
  onCommit(v: string): void;
  accept?(v: string): boolean;
  placeholder?: string;
  title?: string;
  style?: CSSProperties;
  disabled?: boolean;
}

/** Insert or append a `{variable}` token into an `id_format` template at `[start, end]`. */
export function insertIdVariable(current: string, token: string, start = current.length, end = start): string {
  return current.slice(0, start) + token + current.slice(end);
}

/** Effective name of `topo[index]` as `parseVirtual` resolves it (`trimmed name` or `link ${index + 1}`). */
function effectiveLinkName(entry: YamlValue, index: number): string {
  if (isObj(entry) && entry.name !== undefined && entry.name !== null && typeof entry.name !== 'object') {
    const trimmed = String(entry.name).trim();
    if (trimmed) return trimmed;
  }
  return `link ${index + 1}`;
}

/** Whether `candidate` is a valid, non-duplicate partition key for `partitions[index]` on a group. */
export function canAcceptPartitionKey(partitions: readonly YamlValue[], index: number, candidate: string): boolean {
  if (!NAME.test(candidate)) return false;
  return !partitions.some((q, j) => j !== index && isObj(q) && text(q.key) === candidate);
}

/** Whether `candidate` is a non-empty, non-duplicate link name for `topo[index]`. */
export function canAcceptLinkName(topo: readonly YamlValue[], index: number, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return !topo.some((entry, j) => j !== index && isObj(entry) && effectiveLinkName(entry, j) === trimmed);
}

/** A text input that commits on Enter or leaving the field (Esc puts the value back), so typing is not an edit. */
export function Draft({ value, label, onCommit, accept, placeholder, title, style, disabled }: DraftProps) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft === value) return;
    if (accept && !accept(draft)) { setDraft(value); return; }
    onCommit(draft);
  };
  return (
    <input aria-label={label} title={title ?? label} placeholder={placeholder} value={draft} style={style} disabled={disabled}
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') setDraft(value);
      }} />
  );
}

/** Compatible IT `RackDesign` options for a topology group, with rack-mounted placement count (or total rack-mounted IT count when `deviceType` is unset). */
export function compatibleGroupRackDesigns(
  lib: Library,
  rackDesigns: readonly RackDesign[],
  deviceType: string | undefined,
): { design: RackDesign; count: number }[] {
  const targetDev = deviceType ? lib.devices.get(deviceType) : undefined;
  const out: { design: RackDesign; count: number }[] = [];
  for (const design of rackDesigns) {
    if (!isItRackDesign(lib, design)) continue;
    const tpl = lib.racks.get(design.templateId);
    if (targetDev && tpl && unitSystemProblem(targetDev, tpl)) continue;
    let count = 0;
    for (const p of design.placements) {
      if (p.mount.kind !== 'rack' || isUnmountedPlacement(lib, design, p)) continue;
      if (deviceType && p.deviceId !== deviceType) continue;
      const dev = lib.devices.get(p.deviceId);
      if (!deviceType && dev && !isTopoGroupDevice(dev)) continue;
      count += dev ? repeatCount(dev, p.repeat) : 1;
    }
    if (count > 0) {
      out.push({ design, count });
    }
  }
  return out.sort((a, b) => a.design.name.localeCompare(b.design.name));
}

interface Props {
  lib: Library;
  /** Optional Rack Designer designs for per-group `rack_design` selection. */
  rackDesigns?: readonly RackDesign[];
  /** Optional topology display name (fallback placeholder for `DC id` when `virtual.name` is empty). */
  topoName?: string;
  /** The file as it is now (edits apply to it). */
  source: string;
  virtual: VirtualTopo;
  hardware: Map<string, GroupHardware>;
  selection?: TopoSelection;
  onSelect(sel: TopoSelection | undefined): void;
  /** The edited file; `renamed` when a group got a new name (the view and selection follow it); `renamedLink` when a link got a new name. */
  onSource(source: string, renamed?: { from: string; to: string }, renamedLink?: { from: string; to: string; index?: number }): void;
  /** Optional notification when one of `group`'s partition keys is renamed (`from` -> `to`). */
  onPartitionRename?(group: string, from: string, to: string): void;
}

/**
 * Sidebar panel under the topology list (`topo.left-bottom`): shows `DC spec` when nothing is selected, or edits
 * the selected diagram block / link in place in the file (only the lines they sit on change).
 */
export const TopoInspector = memo(function TopoInspector(props: Props) {
  const { source, selection, onSelect } = props;
  const doc = useMemo(() => {
    try {
      return topoDoc(source);
    } catch {
      return undefined;
    }
  }, [source]);

  const selectedGroupObj =
    doc && selection?.kind === 'group' && isObj(doc.device_set_groups)
      ? doc.device_set_groups[selection.name]
      : undefined;
  const selectedLinkObj =
    doc && selection?.kind === 'link' && Array.isArray(doc.topo)
      ? doc.topo[selection.index]
      : undefined;
  const isStaleSelection = Boolean(
    doc &&
      selection &&
      ((selection.kind === 'group' && !isObj(selectedGroupObj)) ||
        (selection.kind === 'link' && !isObj(selectedLinkObj))),
  );

  useEffect(() => {
    if (isStaleSelection) onSelect(undefined);
  }, [isStaleSelection, onSelect]);

  useEffect(() => {
    if (!selection || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as { tagName?: string } | null)?.tagName?.toUpperCase();
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (e.key === 'Escape' && !typing) onSelect(undefined);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selection, onSelect]);

  if (!doc) return <div className="topo-insp"><p className="muted">Fix the YAML problems to edit here.</p></div>;
  if (selection?.kind === 'group' && isObj(selectedGroupObj)) {
    return <GroupPanel key={selection.name} {...props} doc={doc} name={selection.name} g={selectedGroupObj} />;
  }
  if (selection?.kind === 'link' && isObj(selectedLinkObj)) {
    return <LinkPanel {...props} doc={doc} index={selection.index} t={selectedLinkObj} />;
  }
  return <DcSpecPanel {...props} doc={doc} />;
});

function DcSpecPanel({ topoName, source, virtual, onSource, doc }: Props & { doc: Obj }) {
  const liveDcText = (key: 'id' | 'row_blocks' | 'rows_per_block' | 'tiles_per_row' | 'row_power_kw'): string => {
    const raw = isObj(doc.dc) ? doc.dc[key] : undefined;
    return raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw);
  };

  const summary = formatDcSpecSummary({
    id: liveDcText('id').trim() || undefined,
    rowBlocks: parseOptionalPositiveInt(liveDcText('row_blocks')),
    rowsPerBlock: parseOptionalPositiveInt(liveDcText('rows_per_block')),
    tilesPerRow: parseOptionalPositiveInt(liveDcText('tiles_per_row')),
    rowPowerKw: parseOptionalPositiveNumber(liveDcText('row_power_kw')),
  });

  return (
    <div className="topo-insp">
      <div className="topo-insp-head">
        <h3>DC spec</h3>
      </div>
      <p className="muted topo-insp-note">
        Select a block or link in the diagram to inspect it; click empty canvas or press Esc to return here.
      </p>
      <Field label="DC id">
        <Draft
          label="DC id"
          title="DC id (dc.id in YAML)"
          placeholder={virtual.name || topoName || undefined}
          value={liveDcText('id')}
          onCommit={(v) => onSource(setDcId(source, v))}
        />
      </Field>
      <div className="row2">
        <Field label="Row blocks">
          <Draft
            label="Row blocks"
            title="Row blocks (dc.row_blocks in YAML)"
            placeholder="—"
            value={liveDcText('row_blocks')}
            accept={acceptOptionalPositiveInt}
            onCommit={(v) => onSource(setDcField(source, 'row_blocks', parseOptionalPositiveInt(v)))}
          />
        </Field>
        <Field label="Rows / block">
          <Draft
            label="Rows / block"
            title="Rows per block (dc.rows_per_block in YAML)"
            placeholder="—"
            value={liveDcText('rows_per_block')}
            accept={acceptOptionalPositiveInt}
            onCommit={(v) => onSource(setDcField(source, 'rows_per_block', parseOptionalPositiveInt(v)))}
          />
        </Field>
      </div>
      <div className="row2">
        <Field label="Tiles / row">
          <Draft
            label="Tiles / row"
            title="Tiles per row (dc.tiles_per_row in YAML)"
            placeholder="—"
            value={liveDcText('tiles_per_row')}
            accept={acceptOptionalPositiveInt}
            onCommit={(v) => onSource(setDcField(source, 'tiles_per_row', parseOptionalPositiveInt(v)))}
          />
        </Field>
        <Field label="Row power (kW)">
          <Draft
            label="Row power (kW)"
            title="Row power budget in kW (dc.row_power_kw in YAML)"
            placeholder="—"
            value={liveDcText('row_power_kw')}
            accept={acceptOptionalPositiveNumber}
            onCommit={(v) => onSource(setDcField(source, 'row_power_kw', parseOptionalPositiveNumber(v)))}
          />
        </Field>
      </div>
      {summary && (
        <p className="muted topo-insp-note" aria-label="DC hall summary">
          {`Hall summary: ${summary}`}
        </p>
      )}
    </div>
  );
}

function Head({ title, onClose, onDelete, what }: { title: string; onClose(): void; onDelete(): void; what: string }) {
  return (
    <div className="topo-insp-head">
      <h3>{title}</h3>
      <div className="topo-insp-head-actions">
        <Button variant="danger" title={`Delete ${what}`} onClick={onDelete}>Delete</Button>
        <Button className="btn-icon" aria-label="Deselect" title="Deselect and show DC spec (Esc)" onClick={onClose}>✕</Button>
      </div>
    </div>
  );
}

function RemoveButton({ label, onClick }: { label: string; onClick(): void }) {
  return <Button className="btn-icon" variant="danger" aria-label={label} title={label} onClick={onClick}>✕</Button>;
}

const EMPTY_RACK_DESIGNS: readonly RackDesign[] = [];

function GroupPanel({
  lib,
  rackDesigns = EMPTY_RACK_DESIGNS,
  source,
  virtual,
  hardware,
  onSource,
  onPartitionRename,
  onSelect,
  doc,
  name,
  g,
}: Props & { doc: Obj; name: string; g: Obj }) {
  const set = (path: YamlPath, v: YamlValue | undefined, opts?: EditOptions) => onSource(setGroupField(source, name, path, v, opts));
  const groups = Object.keys(isObj(doc.device_set_groups) ? doc.device_set_groups : {});
  const free = (n: string) => NAME.test(n) && !groups.includes(n);
  const partitions = Array.isArray(g.partitions) ? g.partitions : [];
  const pools = isObj(g.ports) ? g.ports : {};
  const deviceType = typeof g.device_type === 'string' ? g.device_type : '';
  const rackDesignId = typeof g.rack_design === 'string' ? g.rack_design.trim() : text(g.rack_design).trim();
  const device = lib.devices.get(deviceType || undefined);
  const vg = virtual.groups.find((x) => x.name === name);
  const compatibleRackDesigns = useMemo(
    () => compatibleGroupRackDesigns(lib, rackDesigns, deviceType || undefined),
    [lib, rackDesigns, deviceType],
  );
  const invalidRackDesignLabel = useMemo(() => {
    if (!rackDesignId) return undefined;
    if (compatibleRackDesigns.some((x) => x.design.id === rackDesignId)) return undefined;
    const existing = rackDesigns.find((d) => d.id === rackDesignId);
    return existing ? `${existing.name} (incompatible)` : `${rackDesignId} (not in Rack Designer)`;
  }, [rackDesignId, compatibleRackDesigns, rackDesigns]);
  // The device type is picked within a category (the current type's, else every device until one is chosen),
  // among topology-eligible IT/network/patch/console devices (excluding PDUs, power shelves, cooling, facility, and fillers).
  const all = useMemo(
    () =>
      lib.devices
        .items()
        .filter(isTopoGroupDevice)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [lib],
  );
  const validDevice = Boolean(device && isTopoGroupDevice(device));
  const [category, setCategory] = useState<DeviceCategory | ''>(validDevice && device ? device.category : '');
  useEffect(() => {
    if (validDevice && device) setCategory(device.category);
    else if (!deviceType) setCategory('');
  }, [validDevice, device, deviceType]);
  const categories = useMemo(
    () => DEVICE_CATEGORIES.filter((c) => all.some((d) => d.category === c)),
    [all],
  );
  const devices = useMemo(
    () => all.filter((d) => !category || d.category === category || d.id === deviceType),
    [all, category, deviceType],
  );
  /** A pool's ports, whether it is written as its ports or as a map with its optic. */
  const portsOf = (v: YamlValue) => (isObj(v) ? v.ports : v);
  /** Sets a pool's optic; a pool left with only its ports is written as its ports again. */
  const setOptic = (pool: string, id: string | undefined) => {
    const raw = pools[pool];
    // Its ports become `ports:` of a block map, like the pools written by hand.
    if (!isObj(raw)) { if (id) set(['ports', pool], { ports: raw ?? '', optic: id }, { block: true }); return; }
    set(['ports', pool, 'optic'], id);
  };
  // Optics the pool's cages take (memoized per `[lib, deviceType, device, vg]` so typing in `Device ID format` skips pool expansion).
  const poolOpticsByPool = useMemo(() => {
    const sortedOptics = lib.optics
      .items()
      .filter((o) => !isLaserSourceOptic(o))
      .sort((a, b) => a.name.localeCompare(b.name));
    const map = new Map<string, typeof sortedOptics>();
    if (!vg) return map;
    for (const pool of Object.keys(vg.pools)) {
      if ((vg.poolNames[pool]?.length ?? 0) === 0) {
        map.set(pool, []);
        continue;
      }
      if (!deviceType) {
        map.set(pool, sortedOptics);
        continue;
      }
      if (!device) {
        map.set(pool, []);
        continue;
      }
      const cg = poolCageGroups(device, vg, pool);
      map.set(
        pool,
        cg.length === 0
          ? []
          : sortedOptics.filter((o) => cg.every((c) => !isEnginePort(c) && c.role !== 'laser' && opticFitsCage(c, o) && o.speedGbps <= c.speedGbps)),
      );
    }
    return map;
  }, [lib, deviceType, device, vg]);
  const opticsFor = (pool: string) => {
    const cached = poolOpticsByPool.get(pool);
    if (cached) return cached;
    if (!vg || (vg.poolNames[pool]?.length ?? 0) === 0) return [];
    const sortedOptics = lib.optics
      .items()
      .filter((o) => !isLaserSourceOptic(o))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!deviceType) return sortedOptics;
    if (!device) return [];
    const cg = poolCageGroups(device, vg, pool);
    if (cg.length === 0) return [];
    return sortedOptics.filter((o) => cg.every((c) => !isEnginePort(c) && c.role !== 'laser' && opticFitsCage(c, o) && o.speedGbps <= c.speedGbps));
  };
  const remove = () => {
    const n = linksOfGroup(source, name).length;
    if (!confirm(`Delete group ${name}${n ? ` and the ${n} link${n > 1 ? 's' : ''} using it` : ''}?`)) return;
    onSource(deleteGroup(source, name));
    onSelect(undefined);
  };
  const newKey = (base: string, taken: string[]) => { let i = 1; while (taken.includes(`${base}${i}`)) i++; return `${base}${i}`; };
  const savedIdFormat = text(g.id_format);
  const [idFormatDraft, setIdFormatDraft] = useState(savedIdFormat);
  useEffect(() => setIdFormatDraft(savedIdFormat), [savedIdFormat]);
  const idFormatRef = useRef<HTMLInputElement>(null);
  const commitIdFormat = () => {
    if (idFormatDraft === savedIdFormat) return;
    set(['id_format'], idFormatDraft.trim() || undefined);
  };
  const applyIdToken = (token: string) => {
    const el = idFormatRef.current;
    const active = el && typeof document !== 'undefined' && document.activeElement === el;
    const start = active ? (el.selectionStart ?? idFormatDraft.length) : idFormatDraft.length;
    const end = active ? (el.selectionEnd ?? idFormatDraft.length) : idFormatDraft.length;
    const next = insertIdVariable(idFormatDraft, token, start, end);
    setIdFormatDraft(next);
    set(['id_format'], next.trim() || undefined);
    if (el && typeof requestAnimationFrame === 'function') {
      const caret = start + token.length;
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(caret, caret);
      });
    }
  };
  const idHints = useMemo(() => (vg ? supportedIdVariables(vg, virtual) : []), [vg, virtual]);
  const previewFor = useMemo(() => (vg ? createGroupIdPreviewer(vg, virtual) : undefined), [vg, virtual]);
  const idPreview = previewFor ? previewFor(idFormatDraft.trim() || undefined) : { count: 0 };
  const previewText = idPreview.count === 0
    ? 'No devices generated'
    : idPreview.count === 1
      ? `Preview: ${idPreview.first}`
      : `Preview: ${idPreview.first} … ${idPreview.last}`;
  return (
    <div className="topo-insp">
      <Head title="Device set group" what={`group ${name}`} onClose={() => onSelect(undefined)} onDelete={remove} />
      <Field label="Name">
        <Draft value={name} label="Group name" accept={free}
          onCommit={(to) => { onSource(renameGroup(source, name, to), { from: name, to }); }} />
      </Field>
      <div className="row2">
        <Field label="Role"><Draft value={text(g.role)} label="Role" accept={(v) => !!v.trim()} onCommit={(v) => set(['role'], v.trim())} /></Field>
        <Field label="Count"><Draft value={text(g.count)} label="Count" accept={(v) => parseOptionalPositiveInt(v) !== undefined} onCommit={(v) => set(['count'], parseOptionalPositiveInt(v)!)} /></Field>
      </div>
      <Field label="Device ID format">
        <input
          ref={idFormatRef}
          aria-label="Device ID format"
          title="Device ID format"
          placeholder={DEFAULT_ID_FORMAT}
          value={idFormatDraft}
          onChange={(e) => setIdFormatDraft(e.target.value)}
          onBlur={commitIdFormat}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') setIdFormatDraft(savedIdFormat);
          }}
        />
      </Field>
      {idHints.length > 0 && (
        <div className="topo-var-chips" aria-label="Supported device ID variables">
          {idHints.map((h) => (
            <button
              key={h.token}
              type="button"
              className="topo-var-chip"
              title={`${h.description} (e.g. ${h.example})`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyIdToken(h.token)}
            >
              {h.token}
            </button>
          ))}
          <button
            type="button"
            className="topo-var-chip"
            title="Zero-pad any numeric index to N digits (e.g. {device.index:2}, {set.index:3})"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => applyIdToken('{set.index:3}')}
          >
            {'{set.index:3}'}
          </button>
        </div>
      )}
      <p className="muted topo-insp-note">{previewText}</p>
      <Field label="Category">
        <select aria-label="Device category" value={category} onChange={(e) => setCategory(e.target.value as DeviceCategory | '')}>
          <option value="">every category</option>
          {categories.map((c) => <option key={c} value={c}>{categoryPickerLabel(c)}</option>)}
        </select>
      </Field>
      <Field label="Device type">
        <select aria-label="Device type" value={deviceType} onChange={(e) => set(['device_type'], e.target.value || undefined)}>
          <option value="">none</option>
          {deviceType && !validDevice && (
            <option value={deviceType}>{device ? `${device.name} (incompatible)` : `${deviceType} (not in Devices)`}</option>
          )}
          {devices.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </Field>
      {device && (
        <p className="muted topo-insp-note">
          {`Breakout profile: ${hardware.get(name)?.profile?.name ?? 'none fits the ports'} (matched to the port pools)`}
        </p>
      )}
      <Field label="Rack design">
        <select
          aria-label="Rack design"
          value={rackDesignId}
          onChange={(e) => set(['rack_design'], e.target.value || undefined)}
        >
          <option value="">Auto (match from Rack Designer)</option>
          {invalidRackDesignLabel && <option value={rackDesignId}>{invalidRackDesignLabel}</option>}
          {compatibleRackDesigns.map(({ design, count }) => (
            <option key={design.id} value={design.id}>
              {`${design.name} (${count} ${count === 1 ? 'placement' : 'placements'})`}
            </option>
          ))}
        </select>
      </Field>

      <Section title="Partitions" actions={
        <Button className="btn-icon" aria-label="Add partition" title="Add partition"
          onClick={() => set(['partitions', partitions.length], { key: newKey('part', partitions.map((p) => (isObj(p) ? text(p.key) : ''))), count: 1 })}>+</Button>}>
        {partitions.length > 0 && (
          <div className="topo-insp-grid part">
            <span className="head">Key</span><span className="head">Count</span><span className="head num" title="Devices per set: the group's count ÷ count">Size</span><span />
            {partitions.map((p, i) => {
              if (!isObj(p)) return null;
              const curKey = text(p.key);
              return (
                <Fragment key={i}>
                  <Draft
                    value={curKey}
                    label={`Partition ${i + 1} key`}
                    accept={(v) => canAcceptPartitionKey(partitions, i, v)}
                    onCommit={(v) => {
                      const next = renamePartition(source, name, i, v);
                      if (next === source) return;
                      onSource(next);
                      if (curKey && curKey !== v) onPartitionRename?.(name, curKey, v);
                    }}
                  />
                  {isObj(p.sizes) ? (
                    <Draft value={sizesText(p.sizes)} label={`Partition ${i + 1} sizes`} title="Devices per set: 1: 54, 2: 18" style={{ gridColumn: 'span 2' }}
                      accept={(v) => !!parseSizes(v)} onCommit={(v) => set(['partitions', i, 'sizes'], parseSizes(v)!)} />
                  ) : (
                    <>
                      <Draft value={text(p.count)} label={`Partition ${i + 1} count`} accept={(v) => parseOptionalPositiveInt(v) !== undefined} onCommit={(v) => set(['partitions', i, 'count'], parseOptionalPositiveInt(v)!)} />
                      <span className="num muted" aria-label={`Partition ${i + 1} size`} title="Devices per set: the group's count ÷ count">
                        {sizeText(vg?.partitions.find((x) => x.key === curKey)?.size)}
                      </span>
                    </>
                  )}
                  <RemoveButton label={`Remove partition ${curKey}`} onClick={() => set(['partitions', i], undefined)} />
                </Fragment>
              );
            })}
          </div>
        )}
      </Section>

      <Section title="Port pools" actions={
        <Button className="btn-icon" aria-label="Add port pool" title="Add port pool"
          onClick={() => set(['ports', newKey('pool', Object.keys(pools))], 'p{1-4}')}>+</Button>}>
        {Object.keys(pools).length > 0 && (
          <div className="topo-insp-grid pool">
            <span className="head">Pool</span><span className="head">Ports</span><span className="head num">#</span><span />
            {Object.entries(pools).map(([pool, v]) => {
              const opticId = isObj(v) ? text(v.optic) : '';
              const optics = opticsFor(pool);
              return (
                <Fragment key={pool}>
                  <Draft value={pool} label={`Pool ${pool} name`} accept={(n) => NAME.test(n) && !(n in pools)} onCommit={(n) => onSource(renamePool(source, name, pool, n))} />
                  <Draft value={text(portsOf(v))} label={`Pool ${pool} ports`}
                    title="A port's number is the device port, its letter the lane of the breakout: etp{1-32}{a,b}; a list per peer slot: [etp{1-4}, etp{5-8}]"
                    accept={(s) => poolValue(s) !== undefined} onCommit={(s) => set(isObj(v) ? ['ports', pool, 'ports'] : ['ports', pool], poolValue(s)!)} />
                  <span className="num muted">{vg?.pools[pool] ?? ''}</span>
                  <RemoveButton label={`Remove pool ${pool}`} onClick={() => set(['ports', pool], undefined)} />
                  <div className="topo-insp-gear">
                    <select aria-label={`Pool ${pool} optic`} title={lib.optics.get(opticId || undefined)?.name ?? "Optic in the pool's cages"} value={opticId}
                      onChange={(e) => setOptic(pool, e.target.value || undefined)}>
                      <option value="">no optic</option>
                      {opticId && !optics.some((o) => o.id === opticId) && (
                        <option value={opticId}>{lib.optics.get(opticId) ? `${lib.optics.get(opticId)!.name} (incompatible)` : `${opticId} (unknown)`}</option>
                      )}
                      {optics.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                    </select>
                  </div>
                </Fragment>
              );
            })}
          </div>
        )}
      </Section>
    </div>
  );
}

function LinkPanel({ lib, source, virtual, hardware, onSource, onSelect, doc, index, t }: Props & { doc: Obj; index: number; t: Obj }) {
  const set = (path: YamlPath, v: YamlValue | undefined) => onSource(setLinkField(source, index, path, v));
  const groups = isObj(doc.device_set_groups) ? doc.device_set_groups : {};
  const poolsOf = (group: string) => { const g = groups[group]; return isObj(g) && isObj(g.ports) ? Object.keys(g.ports) : []; };
  const pattern = isObj(t.pattern) ? t.pattern : {};
  const map = Array.isArray(t.map) ? t.map : [];
  const vl = useMemo(() => virtual.links.find((l) => l.index === index), [virtual, index]);
  const cableId = text(t.cable);
  const compatible = useMemo(
    () => (vl ? compatibleLinkCables(lib, virtual, vl, hardware) : []),
    [lib, virtual, vl, hardware],
  );
  const invalidCableLabel = cableId && !compatible.some((c) => c.id === cableId)
    ? (lib.cableMedia.get(cableId) ? `${lib.cableMedia.get(cableId)!.name} (incompatible)` : `${cableId} (unknown)`)
    : undefined;
  const topoList = Array.isArray(doc.topo) ? doc.topo : [];
  const name = text(t.name).trim() || `link ${index + 1}`;
  const remove = () => {
    if (!confirm(`Delete link ${name}?`)) return;
    onSource(deleteLink(source, index));
    onSelect(undefined);
  };
  const end = (side: 'from' | 'to') => {
    const e = isObj(t[side]) ? t[side] : {};
    const group = text(e.group);
    const pools = poolsOf(group);
    const filters = isObj(e.filters) ? Object.entries(e.filters).map(([k, v]) => `${k} = ${text(v)}`).join(', ') : '';
    return (
      <Section title={side === 'from' ? 'From' : 'To'}>
        <div className="row2">
          <Field label="Group">
            <select aria-label={`${side} group`} value={group} onChange={(ev) => {
              const g = ev.target.value;
              let s = setLinkField(source, index, [side, 'group'], g);
              // A pool the new group lacks: its first pool.
              if (!poolsOf(g).includes(text(e.ports)) && poolsOf(g).length) s = setLinkField(s, index, [side, 'ports'], poolsOf(g)[0]);
              onSource(s);
            }}>
              {!(group in groups) && <option value={group}>{group || '—'}</option>}
              {Object.keys(groups).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </Field>
          <Field label="Port pool">
            <select aria-label={`${side} port pool`} value={text(e.ports)} onChange={(ev) => set([side, 'ports'], ev.target.value)}>
              {!pools.includes(text(e.ports)) && <option value={text(e.ports)}>{text(e.ports) || '—'}</option>}
              {pools.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </Field>
        </div>
        <Field label="Key (instances pair by it)">
          <Draft value={text(e.key)} label={`${side} key`} placeholder="${partition}, e.g. ${pod}"
            onCommit={(v) => set([side, 'key'], v.trim() || undefined)} />
        </Field>
        {filters && <p className="muted topo-insp-note">{`Filters: ${filters} (edit in code)`}</p>}
      </Section>
    );
  };
  return (
    <div className="topo-insp">
      <Head title="Link" what={`link ${name}`} onClose={() => onSelect(undefined)} onDelete={remove} />
      <Field label="Name">
        <Draft
          value={text(t.name)}
          label="Link name"
          accept={(v) => canAcceptLinkName(topoList, index, v)}
          onCommit={(v) => {
            const nextName = v.trim();
            const prevName = text(t.name).trim() || (vl?.name ?? `link ${index + 1}`);
            onSource(setLinkField(source, index, ['name'], nextName), undefined, { from: prevName, to: nextName, index });
          }}
        />
      </Field>
      {vl?.links !== undefined && <p className="muted topo-insp-note">{`${vl.links.toLocaleString('en-US')} links`}</p>}
      {end('from')}
      {end('to')}
      <Section title="Pattern">
        <div className="row2">
          <Field label="Type">
            <select aria-label="Pattern type" value={text(pattern.type) || 'mesh'} onChange={(e) => set(['pattern', 'type'], e.target.value)}>
              <option value="mesh">mesh</option>
              <option value="round-robin">round-robin</option>
            </select>
          </Field>
          <Field label="Per pair">
            <Draft value={text(pattern.per_pair) || '1'} label="Links per pair" accept={(v) => parseOptionalPositiveInt(v) !== undefined} onCommit={(v) => set(['pattern', 'per_pair'], parseOptionalPositiveInt(v)!)} />
          </Field>
        </div>
        {map.length > 0 && (
          <p className="muted topo-insp-note">
            {`Map (edit in code): ${map.map((m) => (isObj(m) ? `${Array.isArray(m.from) ? m.from.map(text).join(', ') : text(m.from)} → ${text(m.to)}` : '')).join('; ')}`}
          </p>
        )}
      </Section>
      <Section title="Cable">
        <Field label="Cable">
          <select
            aria-label="Link cable"
            title={lib.cableMedia.get(cableId || undefined)?.name ?? 'Cable joining both ends of this link'}
            value={cableId}
            onChange={(e) => set(['cable'], e.target.value || undefined)}
          >
            <option value="">no cable</option>
            {invalidCableLabel && <option value={cableId}>{invalidCableLabel}</option>}
            {compatible.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
      </Section>
    </div>
  );
}
