import { Fragment, memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Library } from '../../domain/library/library';
import { isEditableEscapeTarget, useEscapeLayer } from '../../ui/escape-layer';
import { parseInlineYaml, type YamlValue } from '../../domain/topo/yaml';
import { flowYaml, type EditOptions, type YamlPath } from '../../domain/topo/yaml-edit';
import {
  deleteGroup,
  deleteLink,
  linksOfGroup,
  readPartitionSizesEntries,
  renameGroup,
  renamePartition,
  renamePool,
  setDcField,
  setDcId,
  setGroupField,
  setLinkField,
  setPartitionSizes,
  setPartitionSplit,
  topoDoc,
  type DcField,
  type PartitionSizesEntries,
} from '../../domain/topo/edit';
import { expandSizesMap } from '../../domain/topo/partitions';
import { createGroupIdPreviewer, DEFAULT_ID_FORMAT, supportedIdVariables } from '../../domain/topo/devices';
import { compatibleLinkCables, compatiblePoolOptics, isItRackDesign, isTopoGroupDevice, type GroupHardware } from '../../domain/topo/hardware';
import { categoryPickerLabel, DEVICE_CATEGORIES } from '../../domain/device/categories';
import type { DeviceCategory } from '../../domain/device/types';
import { isUnmountedPlacement, unitSystemProblem } from '../../domain/design/placement';
import { repeatCount } from '../../domain/design/sizing';
import type { RackDesign } from '../../domain/design/types';
import type { TopoLinkEditHint } from '../../domain/topo/bom';
import type { VirtualTopo } from '../../domain/topo/virtual';
import { Button } from '../../ui/button';
import { Field, Section } from '../../ui/fields';
import { ItemIdField } from '../../ui/item-id-field';
import { ItemSource } from '../../ui/item-source';
import { groupPartitionKeys, LinkEndFiltersEditor, LinkEndKeyField, LinkMapEditor } from './link-panel-editors';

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
/** A derived set size; an uneven split (a problem) shows its fraction. */
const sizeText = (n: number | undefined) => (!n ? '' : Number.isInteger(n) ? String(n) : n.toFixed(2));

const INVALID_EMPTY_PER = '\u0000empty-per';

const scalarKeyText = (v: YamlValue | undefined): string =>
  v === undefined || v === null || typeof v === 'object' ? '' : String(v).trim();

function formatSizesEntryKey(k: string): string {
  return k === '' || k.trim() !== k || /[:#"'{}[\]]/.test(k)
    ? `"${k.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : k;
}

/** Formats ordered `[key, value]` entries of a partition `sizes` map (`1-511: 252, 512: 126`). */
export function formatPartitionSizes(entries: readonly (readonly [string, YamlValue])[]): string {
  return entries.map(([k, v]) => `${formatSizesEntryKey(k)}: ${text(v)}`).join(', ');
}

/**
 * Parses a partition `sizes` input (`1-511: 252, 512: 126`, `1-3,7: 54, east: 54`, or quoted keys)
 * into ordered `[key, count]` tuples, rejecting malformed tokens, reversed/overlapping ranges, and non-positive counts.
 */
export function parsePartitionSizes(raw: string): [string, number][] | undefined {
  const s = raw.trim();
  if (!s || s.startsWith('{') || s.startsWith('[')) return undefined;
  const entries: [string, number][] = [];
  const seenKeys = new Set<string>();
  const rawMap: Record<string, number> = Object.create(null) as Record<string, number>;
  let pos = 0;
  while (pos < s.length) {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    if (pos >= s.length) return undefined;
    let colon = -1;
    let q: string | undefined;
    for (let i = pos; i < s.length; i++) {
      const ch = s[i];
      if (q) {
        if (ch === q && s[i - 1] !== '\\') q = undefined;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '{' || ch === '}' || ch === '[' || ch === ']') return undefined;
      else if (ch === ':') {
        colon = i;
        break;
      }
    }
    if (q || colon < 0) return undefined;
    const rawKeyToken = s.slice(pos, colon).trim();
    if (!rawKeyToken) return undefined;
    let key: string;
    if (rawKeyToken.startsWith('"') || rawKeyToken.startsWith("'")) {
      try {
        const parsed = parseInlineYaml(rawKeyToken);
        if (parsed === null || typeof parsed === 'object') return undefined;
        key = String(parsed).trim();
      } catch {
        return undefined;
      }
    } else {
      if (/["']/.test(rawKeyToken)) return undefined;
      key = rawKeyToken;
    }
    if (!key || seenKeys.has(key)) return undefined;

    const afterColon = s.slice(colon + 1);
    const valMatch = /^\s*(\d+)\s*(?:(,)|$)/.exec(afterColon);
    if (!valMatch) return undefined;
    const count = Number(valMatch[1]);
    if (!Number.isSafeInteger(count) || count < 1) return undefined;

    seenKeys.add(key);
    rawMap[key] = count;
    entries.push([key, count]);
    pos = colon + 1 + valMatch[0].length;
    if (valMatch[2] === ',' && pos >= s.length) return undefined;
  }
  if (entries.length === 0) return undefined;
  const expanded = expandSizesMap('_', '_', rawMap);
  if (!expanded.sizes || expanded.problems.length > 0) return undefined;
  return entries;
}

export interface PartitionParentSelectState {
  readonly value: string;
  readonly keysAbove: readonly string[];
  readonly invalidOption?: { readonly value: string; readonly label: string };
}

/** Resolves selectable parent keys written above `index` and any `(invalid — …)` fallback option for `partitions[index].per`. */
export function resolvePartitionParentSelect(
  partitions: readonly YamlValue[],
  index: number,
): PartitionParentSelectState {
  const row = partitions[index];
  const curKey = isObj(row) ? scalarKeyText(row.key) : '';
  const allKeys = new Set<string>();
  const keysAbove: string[] = [];
  const seenAbove = new Set<string>();
  partitions.forEach((entry, j) => {
    if (!isObj(entry)) return;
    const k = scalarKeyText(entry.key);
    if (!k) return;
    allKeys.add(k);
    if (j < index && k !== curKey && !seenAbove.has(k)) {
      seenAbove.add(k);
      keysAbove.push(k);
    }
  });

  if (!isObj(row) || row.per === undefined || row.per === null) {
    return { value: '', keysAbove };
  }

  const invalidReason = (candidate: string): string => {
    if (candidate === curKey) return 'forms a cycle';
    if (allKeys.has(candidate)) return 'must be written above';
    return 'not a partition key';
  };

  if (Array.isArray(row.per)) {
    if (row.per.length === 1) {
      const single = scalarKeyText(row.per[0]);
      if (single) {
        if (keysAbove.includes(single)) return { value: single, keysAbove };
        return {
          value: single,
          keysAbove,
          invalidOption: { value: single, label: `${single} (invalid — ${invalidReason(single)})` },
        };
      }
      const raw = flowYaml(row.per);
      return {
        value: raw,
        keysAbove,
        invalidOption: { value: raw, label: `${raw} (invalid — must name a parent key)` },
      };
    }
    const raw = flowYaml(row.per);
    const detail = row.per.length === 0 ? 'must name a parent key' : 'takes one parent key';
    return {
      value: raw,
      keysAbove,
      invalidOption: { value: raw, label: `${raw} (invalid — ${detail})` },
    };
  }

  if (typeof row.per === 'object') {
    const raw = flowYaml(row.per);
    return {
      value: raw,
      keysAbove,
      invalidOption: { value: raw, label: `${raw} (invalid — must name a parent key)` },
    };
  }

  const trimmed = String(row.per).trim();
  if (!trimmed) {
    return {
      value: INVALID_EMPTY_PER,
      keysAbove,
      invalidOption: { value: INVALID_EMPTY_PER, label: '"" (invalid — empty parent)' },
    };
  }
  if (keysAbove.includes(trimmed)) {
    return { value: trimmed, keysAbove };
  }
  return {
    value: trimmed,
    keysAbove,
    invalidOption: { value: trimmed, label: `${trimmed} (invalid — ${invalidReason(trimmed)})` },
  };
}

interface PartitionRowDerived {
  readonly isSizes: boolean;
  readonly parentSelect: PartitionParentSelectState;
  readonly sizeLabel: string;
  readonly sizesDisplay: string;
  readonly prefillSizesEntries: PartitionSizesEntries;
  readonly equalCountFromSizes: number;
}

function deriveGroupPartitionRows(source: string, groupName: string, g: Obj): PartitionRowDerived[] {
  const rawPartitions = Array.isArray(g.partitions) ? g.partitions : [];
  const groupCount = parseOptionalPositiveInt(text(g.count));
  const seenKeys = new Set<string>();
  const distinctSizesByKey = new Map<string, readonly number[]>();
  const totalSetsByKey = new Map<string, number>();

  return rawPartitions.map((p, i) => {
    const parentSelect = resolvePartitionParentSelect(rawPartitions, i);
    if (!isObj(p)) {
      return {
        isSizes: false,
        parentSelect,
        sizeLabel: '',
        sizesDisplay: '',
        prefillSizesEntries: [['1', 1]],
        equalCountFromSizes: 1,
      };
    }

    const curKey = scalarKeyText(p.key);
    const keyUnique = Boolean(curKey && !seenKeys.has(curKey));
    if (keyUnique) seenKeys.add(curKey);

    const hasPer = p.per !== undefined && p.per !== null;
    const validParent = hasPer && !parentSelect.invalidOption && parentSelect.value ? parentSelect.value : undefined;
    const parentSizes = !hasPer
      ? (groupCount !== undefined ? [groupCount] : undefined)
      : (validParent ? distinctSizesByKey.get(validParent) : undefined);
    const parentTotalSets = !hasPer ? 1 : (validParent ? totalSetsByKey.get(validParent) : undefined);

    const isSizes = p.sizes !== undefined && p.sizes !== null;
    if (isSizes) {
      let sizesDisplay = text(p.sizes);
      let equalCountFromSizes = 1;
      if (isObj(p.sizes)) {
        const ordered = readPartitionSizesEntries(source, groupName, i) ?? Object.entries(p.sizes);
        sizesDisplay = formatPartitionSizes(ordered);
        const expanded = expandSizesMap(groupName, curKey || '_', p.sizes);
        if (expanded.sizes) {
          const vals = Object.values(expanded.sizes);
          equalCountFromSizes = Math.max(1, vals.length);
          if (keyUnique && (!hasPer || validParent) && parentSizes && parentTotalSets !== undefined && groupCount !== undefined) {
            const sum = vals.reduce((a, b) => a + b, 0);
            const sumValid = !hasPer ? sum === groupCount : parentSizes.every((sz) => sz === sum);
            if (sumValid) {
              distinctSizesByKey.set(curKey, [...new Set(vals.filter((v) => v > 0))]);
              totalSetsByKey.set(curKey, parentTotalSets * vals.length);
            }
          }
        } else {
          equalCountFromSizes = Math.max(1, Object.keys(p.sizes).length);
        }
      } else if (Array.isArray(p.sizes)) {
        equalCountFromSizes = Math.max(1, p.sizes.length);
      }
      return {
        isSizes: true,
        parentSelect,
        sizeLabel: '—',
        sizesDisplay,
        prefillSizesEntries: [['1', 1]],
        equalCountFromSizes,
      };
    }

    const c = parseOptionalPositiveInt(text(p.count));
    let sizeLabel = '';
    let prefillPerSet = 1;
    if (c !== undefined && (!hasPer || validParent) && parentSizes && parentSizes.length > 0 && parentTotalSets !== undefined && groupCount !== undefined) {
      if (parentSizes.length === 1) {
        const perSet = parentSizes[0] / c;
        sizeLabel = sizeText(perSet);
        prefillPerSet = Math.max(1, Math.round(perSet));
      } else {
        const bad = parentSizes.find((sz) => !Number.isInteger(sz / c) || sz / c < 1);
        if (bad !== undefined) {
          sizeLabel = sizeText(bad / c);
          prefillPerSet = Math.max(1, Math.round(groupCount / (parentTotalSets * c)));
        } else {
          sizeLabel = '—';
          prefillPerSet = Math.max(1, Math.round(parentSizes[0] / c));
        }
      }
      if (keyUnique && parentSizes.every((sz) => Number.isInteger(sz / c) && sz / c >= 1)) {
        distinctSizesByKey.set(curKey, [...new Set(parentSizes.map((sz) => sz / c))]);
        totalSetsByKey.set(curKey, parentTotalSets * c);
      }
    } else if (!hasPer && groupCount !== undefined && c !== undefined) {
      prefillPerSet = Math.max(1, Math.round(groupCount / c));
    }

    const safeCount = c ?? 1;
    const rangeKey = safeCount > 1 ? `1-${safeCount}` : '1';
    return {
      isSizes: false,
      parentSelect,
      sizeLabel,
      sizesDisplay: '',
      prefillSizesEntries: [[rangeKey, prefillPerSet]],
      equalCountFromSizes: safeCount,
    };
  });
}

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

function formatKw(kw: number): string {
  const rounded = Math.abs(kw - Math.round(kw)) < 1e-9 ? Math.round(kw) : kw;
  return Number.isInteger(rounded)
    ? rounded.toLocaleString('en-US')
    : rounded.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** Derived per-colo and DC total summary note for `DcSpecPanel` when `dc` dimensions and/or power are configured. */
export function formatDcSpecSummary(dc: VirtualTopo['dc']): string | undefined {
  if (!dc) return undefined;
  const { coloRows, coloColumns, coloPowerKw, rowBlocks, rowsPerBlock, tilesPerRow, rowPowerKw } = dc;
  let colos: number | undefined;
  let coloGridText: string | undefined;
  if (coloRows !== undefined && coloColumns !== undefined) {
    colos = coloRows * coloColumns;
    coloGridText = `${coloRows.toLocaleString('en-US')} × ${coloColumns.toLocaleString('en-US')} = ${colos.toLocaleString('en-US')} ${colos === 1 ? 'colo' : 'colos'}`;
  }
  const rowsPerColo =
    rowBlocks !== undefined && rowsPerBlock !== undefined ? rowBlocks * rowsPerBlock : undefined;
  const parts: string[] = [];
  if (rowsPerColo !== undefined) {
    const dims: string[] = [];
    if (coloGridText !== undefined) {
      dims.push(coloGridText);
    }
    dims.push(`${rowsPerColo.toLocaleString('en-US')} ${rowsPerColo === 1 ? 'row' : 'rows'}`);
    if (tilesPerRow !== undefined) {
      dims.push(`${tilesPerRow.toLocaleString('en-US')} ${tilesPerRow === 1 ? 'tile' : 'tiles'}`);
    }
    const dimText = dims.join(' × ');
    parts.push(colos === undefined ? `${dimText} per colo` : dimText);
  } else {
    if (coloGridText !== undefined) {
      parts.push(coloGridText);
    }
    if (rowBlocks !== undefined) {
      parts.push(`${rowBlocks.toLocaleString('en-US')} ${rowBlocks === 1 ? 'row block' : 'row blocks'}/colo`);
    }
    if (rowsPerBlock !== undefined) {
      parts.push(`${rowsPerBlock.toLocaleString('en-US')} rows/block`);
    }
    if (tilesPerRow !== undefined) {
      parts.push(`${tilesPerRow.toLocaleString('en-US')} tiles/row`);
    }
    if (rowPowerKw !== undefined) {
      parts.push(`${formatKw(rowPowerKw)} kW/row`);
    }
  }
  const perColoKw =
    coloPowerKw ?? (rowsPerColo !== undefined && rowPowerKw !== undefined ? rowsPerColo * rowPowerKw : undefined);
  if (perColoKw !== undefined) {
    parts.push(`${formatKw(perColoKw)} kW per colo`);
    if (colos !== undefined) {
      parts.push(`${formatKw(colos * perColoKw)} kW DC`);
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
  normalize?(v: string): string;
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
  return !partitions.some((q, j) => j !== index && isObj(q) && scalarKeyText(q.key) === candidate);
}

/** Whether `candidate` is a non-empty, non-duplicate link name for `topo[index]`. */
export function canAcceptLinkName(topo: readonly YamlValue[], index: number, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return !topo.some((entry, j) => j !== index && isObj(entry) && effectiveLinkName(entry, j) === trimmed);
}

/** A text input that commits on Enter or leaving the field (Esc puts the value back), so typing is not an edit. */
export function Draft({ value, label, onCommit, accept, normalize, placeholder, title, style, disabled }: DraftProps) {
  const [draft, setDraft] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setDraft(value);
  }
  const commit = () => {
    if (draft === value) return;
    if (accept && !accept(draft)) { setDraft(value); return; }
    if (normalize) setDraft(normalize(draft));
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
      if (isUnmountedPlacement(lib, design, p)) continue;
      if (deviceType && p.deviceId !== deviceType) continue;
      const dev = lib.devices.get(p.deviceId);
      if (!deviceType && dev && !isTopoGroupDevice(dev)) continue;
      count += dev ? repeatCount(dev, p.repeat, p.mount) : 1;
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
  /** Optional topology id for resolving its folder source file and default `dc.id`. */
  topoId?: string;
  /** The file as it is now (edits apply to it). */
  source: string;
  virtual: VirtualTopo;
  hardware: Map<string, GroupHardware>;
  selection?: TopoSelection;
  onSelect(sel: TopoSelection | undefined): void;
  /** The edited file; `renamed` when a group got a new name (the view and selection follow it); `linkEdit` when links were renamed, deleted, or inserted. */
  onSource(source: string, renamed?: { from: string; to: string }, linkEdit?: TopoLinkEditHint): void;
  /** Optional notification when one of `group`'s partition keys is renamed (`from` -> `to`). */
  onPartitionRename?(group: string, from: string, to: string): void;
  /** Optional notification when the topology's project `id` is renamed (`oldId` -> `newId`). */
  onRenameId?(oldId: string, newId: string): void;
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

  useEscapeLayer('selection', Boolean(selection), (e) => {
    if (isEditableEscapeTarget(e.target)) return false;
    onSelect(undefined);
    return true;
  });

  const topoId = props.topoId ?? '';
  let body;
  if (!doc) {
    body = <p className="muted">Fix the YAML problems to edit here.</p>;
  } else if (selection?.kind === 'group' && isObj(selectedGroupObj)) {
    body = <GroupPanel key={selection.name} {...props} doc={doc} name={selection.name} g={selectedGroupObj} />;
  } else if (selection?.kind === 'link' && isObj(selectedLinkObj)) {
    body = <LinkPanel {...props} doc={doc} index={selection.index} t={selectedLinkObj} />;
  } else {
    body = <DcSpecPanel {...props} doc={doc} />;
  }
  return (
    <div className="topo-insp">
      <ItemSource section="topologies" itemId={topoId} />
      {topoId && <ItemIdField itemKey="topologies" itemId={topoId} onRenamed={props.onRenameId} />}
      {body}
    </div>
  );
});

function DcSpecPanel({ topoId, source, virtual, onSource, doc }: Props & { doc: Obj }) {
  const liveDcText = (key: DcField): string => {
    const raw = isObj(doc.dc) && Object.hasOwn(doc.dc, key) ? doc.dc[key] : undefined;
    return raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw);
  };

  const summary = formatDcSpecSummary({
    id: liveDcText('id').trim() || undefined,
    coloRows: parseOptionalPositiveInt(liveDcText('colo_rows')),
    coloColumns: parseOptionalPositiveInt(liveDcText('colo_columns')),
    coloPowerKw: parseOptionalPositiveNumber(liveDcText('colo_power_kw')),
    rowBlocks: parseOptionalPositiveInt(liveDcText('row_blocks')),
    rowsPerBlock: parseOptionalPositiveInt(liveDcText('rows_per_block')),
    tilesPerRow: parseOptionalPositiveInt(liveDcText('tiles_per_row')),
    rowPowerKw: parseOptionalPositiveNumber(liveDcText('row_power_kw')),
  });

  const normalizePosInt = (v: string): string => {
    const n = parseOptionalPositiveInt(v);
    return n === undefined ? '' : String(n);
  };
  const normalizePosNum = (v: string): string => {
    const n = parseOptionalPositiveNumber(v);
    return n === undefined ? '' : String(n);
  };

  return (
    <>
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
          placeholder={virtual.id || topoId || undefined}
          value={liveDcText('id')}
          onCommit={(v) => onSource(setDcId(source, v))}
        />
      </Field>
      <div className="row2">
        <Field label="Colo rows">
          <Draft
            label="Colo rows"
            title="Colo rows in the DC grid (dc.colo_rows in YAML)"
            placeholder="—"
            value={liveDcText('colo_rows')}
            accept={acceptOptionalPositiveInt}
            normalize={normalizePosInt}
            onCommit={(v) => onSource(setDcField(source, 'colo_rows', parseOptionalPositiveInt(v)))}
          />
        </Field>
        <Field label="Colo columns">
          <Draft
            label="Colo columns"
            title="Colo columns in the DC grid (dc.colo_columns in YAML)"
            placeholder="—"
            value={liveDcText('colo_columns')}
            accept={acceptOptionalPositiveInt}
            normalize={normalizePosInt}
            onCommit={(v) => onSource(setDcField(source, 'colo_columns', parseOptionalPositiveInt(v)))}
          />
        </Field>
      </div>
      <Field label="Colo power (kW)">
        <Draft
          label="Colo power (kW)"
          title="Colo power budget in kW (dc.colo_power_kw in YAML)"
          placeholder="—"
          value={liveDcText('colo_power_kw')}
          accept={acceptOptionalPositiveNumber}
          normalize={normalizePosNum}
          onCommit={(v) => onSource(setDcField(source, 'colo_power_kw', parseOptionalPositiveNumber(v)))}
        />
      </Field>
      <div className="row2">
        <Field label="Row blocks">
          <Draft
            label="Row blocks"
            title="Row blocks per colo (dc.row_blocks in YAML)"
            placeholder="—"
            value={liveDcText('row_blocks')}
            accept={acceptOptionalPositiveInt}
            normalize={normalizePosInt}
            onCommit={(v) => onSource(setDcField(source, 'row_blocks', parseOptionalPositiveInt(v)))}
          />
        </Field>
        <Field label="Rows / block">
          <Draft
            label="Rows / block"
            title="Rows per block in each colo (dc.rows_per_block in YAML)"
            placeholder="—"
            value={liveDcText('rows_per_block')}
            accept={acceptOptionalPositiveInt}
            normalize={normalizePosInt}
            onCommit={(v) => onSource(setDcField(source, 'rows_per_block', parseOptionalPositiveInt(v)))}
          />
        </Field>
      </div>
      <div className="row2">
        <Field label="Tiles / row">
          <Draft
            label="Tiles / row"
            title="Tiles per row in each colo (dc.tiles_per_row in YAML)"
            placeholder="—"
            value={liveDcText('tiles_per_row')}
            accept={acceptOptionalPositiveInt}
            normalize={normalizePosInt}
            onCommit={(v) => onSource(setDcField(source, 'tiles_per_row', parseOptionalPositiveInt(v)))}
          />
        </Field>
        <Field label="Row power (kW)">
          <Draft
            label="Row power (kW)"
            title="Row power budget in kW in each colo (dc.row_power_kw in YAML)"
            placeholder="—"
            value={liveDcText('row_power_kw')}
            accept={acceptOptionalPositiveNumber}
            normalize={normalizePosNum}
            onCommit={(v) => onSource(setDcField(source, 'row_power_kw', parseOptionalPositiveNumber(v)))}
          />
        </Field>
      </div>
      {summary && (
        <p className="muted topo-insp-note" aria-label="DC summary">
          {summary}
        </p>
      )}
    </>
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
  topoId,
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
  const rowPositionValue = typeof g.row_position === 'string' ? g.row_position.trim() : text(g.row_position).trim();
  const invalidRowPositionLabel =
    rowPositionValue && rowPositionValue !== 'center' && rowPositionValue !== 'ends'
      ? `${rowPositionValue} (invalid — must be center or ends)`
      : undefined;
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
  const ghw = hardware.get(name);
  // Optics the pool's cages take (memoized per `[lib, device, vg, ghw]` so typing in `Device ID format` skips pool expansion).
  const poolOpticsByPool = useMemo(() => {
    const map = new Map<string, ReturnType<typeof compatiblePoolOptics>>();
    if (!vg) return map;
    for (const pool of Object.keys(vg.pools)) {
      map.set(pool, compatiblePoolOptics(lib, vg, pool, device, ghw));
    }
    return map;
  }, [lib, device, vg, ghw]);
  const opticsFor = (pool: string) => {
    const cached = poolOpticsByPool.get(pool);
    if (cached) return cached;
    if (!vg) return [];
    return compatiblePoolOptics(lib, vg, pool, device, ghw);
  };
  const remove = () => {
    const indices = linksOfGroup(source, name);
    const n = indices.length;
    if (!confirm(`Delete group ${name}${n ? ` and the ${n} link${n > 1 ? 's' : ''} using it` : ''}?`)) return;
    onSource(deleteGroup(source, name), undefined, n ? { kind: 'delete', indices } : undefined);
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
  const topoCtx = useMemo(
    () => (virtual.id || !topoId ? virtual : { ...virtual, id: topoId }),
    [virtual, topoId],
  );
  const idHints = useMemo(() => (vg ? supportedIdVariables(vg, topoCtx) : []), [vg, topoCtx]);
  const previewFor = useMemo(() => (vg ? createGroupIdPreviewer(vg, topoCtx) : undefined), [vg, topoCtx]);
  const idPreview = previewFor ? previewFor(idFormatDraft.trim() || undefined) : { count: 0 };
  const previewText = idPreview.count === 0
    ? 'No devices generated'
    : idPreview.count === 1
      ? `Preview: ${idPreview.first}`
      : `Preview: ${idPreview.first} … ${idPreview.last}`;
  return (
    <>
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
      <Field label="Row position">
        <select
          aria-label="Row position"
          value={rowPositionValue}
          onChange={(e) => set(['row_position'], e.target.value || undefined)}
        >
          <option value="">Middle of row — downlink shortest (default)</option>
          {rowPositionValue === 'center' && (
            <option value="center">Middle of row — downlink shortest (center)</option>
          )}
          {invalidRowPositionLabel && <option value={rowPositionValue}>{invalidRowPositionLabel}</option>}
          <option value="ends">Row ends — uplink / aisle shortest</option>
        </select>
      </Field>

      <Section title="Partitions" actions={
        <Button className="btn-icon" aria-label="Add partition" title="Add partition"
          onClick={() => set(['partitions', partitions.length], { key: newKey('part', partitions.map((p) => (isObj(p) ? scalarKeyText(p.key) : ''))), count: 1 })}>+</Button>}>
        {partitions.length > 0 && (() => {
          const derivedRows = deriveGroupPartitionRows(source, name, g);
          return (
            <div className="topo-insp-grid part">
              <span className="head">Key</span>
              <span className="head">Count / sizes</span>
              <span className="head num" title="Devices per set (per parent set when parent is set; — when uneven)">Size</span>
              <span />
              {partitions.map((p, i) => {
                if (!isObj(p)) return null;
                const curKey = scalarKeyText(p.key);
                const rowDerived = derivedRows[i];
                const { parentSelect, isSizes, sizeLabel, sizesDisplay, prefillSizesEntries, equalCountFromSizes } = rowDerived;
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
                    {isSizes ? (
                      <Draft
                        key="sizes"
                        value={sizesDisplay}
                        label={`Partition ${i + 1} sizes`}
                        placeholder="e.g. 1-511: 252, 512: 126"
                        title="Devices per set (value or range: count, e.g. 1-511: 252, 512: 126)"
                        accept={(v) => parsePartitionSizes(v) !== undefined}
                        normalize={(v) => {
                          const parsed = parsePartitionSizes(v);
                          return parsed ? formatPartitionSizes(parsed) : v;
                        }}
                        onCommit={(v) => {
                          const parsed = parsePartitionSizes(v);
                          if (parsed) onSource(setPartitionSizes(source, name, i, parsed));
                        }}
                      />
                    ) : (
                      <Draft
                        key="count"
                        value={text(p.count)}
                        label={`Partition ${i + 1} count`}
                        accept={(v) => parseOptionalPositiveInt(v) !== undefined}
                        normalize={(v) => String(parseOptionalPositiveInt(v) ?? v)}
                        onCommit={(v) => set(['partitions', i, 'count'], parseOptionalPositiveInt(v)!)}
                      />
                    )}
                    <span
                      className="num muted"
                      aria-label={`Partition ${i + 1} size`}
                      title={isSizes ? 'Uneven split (configured via sizes)' : 'Devices per set'}
                    >
                      {sizeLabel}
                    </span>
                    <RemoveButton
                      label={curKey ? `Remove partition ${curKey}` : `Remove partition ${i + 1}`}
                      onClick={() => set(['partitions', i], undefined)}
                    />
                    <div className="topo-insp-part-meta">
                      <select
                        aria-label={`Partition ${i + 1} parent`}
                        title="Parent partition whose sets this partition splits (per in YAML)"
                        value={parentSelect.value}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (next === INVALID_EMPTY_PER) return;
                          set(['partitions', i, 'per'], next || undefined);
                        }}
                      >
                        <option value="">— (whole group)</option>
                        {parentSelect.invalidOption && (
                          <option value={parentSelect.invalidOption.value}>{parentSelect.invalidOption.label}</option>
                        )}
                        {parentSelect.keysAbove.map((k) => (
                          <option key={k} value={k}>
                            {k}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`Partition ${i + 1} split`}
                        title="Split mode: equal sets (count) or uneven sets (sizes)"
                        value={isSizes ? 'sizes' : 'count'}
                        onChange={(e) => {
                          const mode = e.target.value;
                          if (mode === 'sizes' && !isSizes) {
                            onSource(setPartitionSplit(source, name, i, { kind: 'sizes', entries: prefillSizesEntries }));
                          } else if (mode === 'count' && isSizes) {
                            onSource(setPartitionSplit(source, name, i, { kind: 'count', count: equalCountFromSizes }));
                          }
                        }}
                      >
                        <option value="count">Equal (count)</option>
                        <option value="sizes">Uneven (sizes)</option>
                      </select>
                    </div>
                  </Fragment>
                );
              })}
            </div>
          );
        })()}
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
    </>
  );
}

function LinkPanel({ lib, source, virtual, hardware, onSource, onSelect, doc, index, t }: Props & { doc: Obj; index: number; t: Obj }) {
  const set = (path: YamlPath, v: YamlValue | undefined) => onSource(setLinkField(source, index, path, v));
  const groups = isObj(doc.device_set_groups) ? doc.device_set_groups : {};
  const poolsOf = (group: string) => { const g = Object.hasOwn(groups, group) ? groups[group] : undefined; return isObj(g) && isObj(g.ports) ? Object.keys(g.ports) : []; };
  const pattern = isObj(t.pattern) ? t.pattern : {};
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
    onSource(deleteLink(source, index), undefined, { kind: 'delete', indices: [index] });
    onSelect(undefined);
  };
  const end = (side: 'from' | 'to') => {
    const e = isObj(t[side]) ? t[side] : {};
    const group = text(e.group);
    const pools = poolsOf(group);
    const partitionKeys = groupPartitionKeys(groups, group);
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
              {!Object.hasOwn(groups, group) && <option value={group}>{group || '—'}</option>}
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
        <LinkEndKeyField
          side={side}
          value={text(e.key)}
          partitionKeys={partitionKeys}
          onCommit={(v) => set([side, 'key'], v)}
        />
        <LinkEndFiltersEditor
          side={side}
          filters={e.filters}
          partitionKeys={partitionKeys}
          onSetField={set}
        />
      </Section>
    );
  };
  return (
    <>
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
      </Section>
      <LinkMapEditor
        map={t.map}
        fromKey={text(isObj(t.from) ? t.from.key : undefined)}
        toKey={text(isObj(t.to) ? t.to.key : undefined)}
        onSetField={set}
      />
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
    </>
  );
}
