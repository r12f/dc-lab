import { Fragment, useMemo, useRef, useState } from 'react';
import { keyVars } from '../../domain/topo/virtual';
import type { YamlValue } from '../../domain/topo/yaml';
import { flowYaml, type YamlPath } from '../../domain/topo/yaml-edit';
import { Button } from '../../ui/button';
import { Field, Section } from '../../ui/fields';

type YamlObj = { [k: string]: YamlValue };

const isObj = (v: YamlValue | undefined): v is YamlObj =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const scalarDisplay = (v: YamlValue | undefined): string =>
  v === undefined || v === null ? '' : typeof v === 'object' ? flowYaml(v) : String(v);

export interface LinkKeyVariableChip {
  token: string;
  description: string;
}

/** Insert or replace `token` at `[start, end]` inside a template string. */
export function insertTemplateToken(current: string, token: string, start = current.length, end = start): string {
  return current.slice(0, start) + token + current.slice(end);
}

/** Partition keys defined on `groups[group]` in written order (deduplicated, non-empty). */
export function groupPartitionKeys(groups: Readonly<Record<string, YamlValue>>, group: string): string[] {
  if (!Object.hasOwn(groups, group)) return [];
  const g = groups[group];
  if (!isObj(g) || !Array.isArray(g.partitions)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of g.partitions) {
    if (!isObj(p)) continue;
    const raw = p.key;
    const key = raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** Variable chips for a link end's `Key` field: `${<key>}` for each partition key, followed by `${<key>.index}`. */
export function supportedLinkKeyVariables(partitionKeys: readonly string[]): LinkKeyVariableChip[] {
  return [
    ...partitionKeys.map((k) => ({
      token: `\${${k}}`,
      description: `Partition ${k} value`,
    })),
    ...partitionKeys.map((k) => ({
      token: `\${${k}.index}`,
      description: `Device index in ${k} set`,
    })),
  ];
}

/** Selectable filter keys for a link end: `<partitionKey>` and `<partitionKey>.index`. */
export function filterKeyOptions(partitionKeys: readonly string[]): string[] {
  return [...partitionKeys, ...partitionKeys.map((k) => `${k}.index`)];
}

/** Parse comma-separated `map[].from` values into trimmed non-empty strings. */
export function parseMapFromValues(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Format a `map[].from` YAML value (`string[]` or scalar) as comma-separated text (`"1, 5"`). */
export function formatMapFromValues(raw: YamlValue | undefined): string {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => scalarDisplay(item).trim())
      .filter((item) => item.length > 0)
      .join(', ');
  }
  return scalarDisplay(raw).trim();
}

function nextFallbackKey(base: string, existing: Readonly<Record<string, YamlValue>>): string {
  let i = 1;
  while (Object.hasOwn(existing, `${base}${i}`)) i += 1;
  return `${base}${i}`;
}

interface CommitInputProps {
  value: string;
  label: string;
  placeholder?: string;
  accept?(v: string): boolean;
  normalize?(v: string): string;
  onCommit(v: string): void;
}

function CommitInput({ value, label, placeholder, accept, normalize, onCommit }: CommitInputProps) {
  const [draft, setDraft] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setDraft(value);
  }
  const commit = () => {
    if (draft === value) return;
    if (accept && !accept(draft)) {
      setDraft(value);
      return;
    }
    if (normalize) setDraft(normalize(draft));
    onCommit(draft);
  };
  return (
    <input
      aria-label={label}
      title={label}
      placeholder={placeholder}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') setDraft(value);
      }}
    />
  );
}

export interface LinkEndKeyFieldProps {
  side: 'from' | 'to';
  value: string;
  partitionKeys: readonly string[];
  onCommit(next: string | undefined): void;
}

export function LinkEndKeyField({ side, value, partitionKeys, onCommit }: LinkEndKeyFieldProps) {
  const [draft, setDraft] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setDraft(value);
  }
  const inputRef = useRef<HTMLInputElement>(null);
  const chips = useMemo(() => supportedLinkKeyVariables(partitionKeys), [partitionKeys]);

  const commitDraft = () => {
    const trimmed = draft.trim();
    if (trimmed !== draft) setDraft(trimmed);
    if (trimmed === value) return;
    onCommit(trimmed || undefined);
  };

  const applyToken = (token: string) => {
    const el = inputRef.current;
    const active = Boolean(el && typeof document !== 'undefined' && document.activeElement === el);
    const start = active && el ? (el.selectionStart ?? draft.length) : draft.length;
    const end = active && el ? (el.selectionEnd ?? draft.length) : draft.length;
    const next = insertTemplateToken(draft, token, start, end);
    setDraft(next);
    onCommit(next.trim() || undefined);
    if (el && typeof requestAnimationFrame === 'function') {
      const caret = start + token.length;
      requestAnimationFrame(() => {
        if (typeof el.focus === 'function') el.focus();
        if (typeof el.setSelectionRange === 'function') el.setSelectionRange(caret, caret);
      });
    }
  };

  return (
    <>
      <Field label="Key (instances pair by it)">
        <input
          ref={inputRef}
          aria-label={`${side} key`}
          title={`${side} key`}
          placeholder="${partition}, e.g. ${pod}"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') setDraft(value);
          }}
        />
      </Field>
      {chips.length > 0 && (
        <div className="topo-var-chips" aria-label={side === 'from' ? 'From key variables' : 'To key variables'}>
          {chips.map((c) => (
            <button
              key={c.token}
              type="button"
              className="topo-var-chip"
              title={c.description}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyToken(c.token)}
            >
              {c.token}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export interface LinkEndFiltersEditorProps {
  side: 'from' | 'to';
  filters: YamlValue | undefined;
  partitionKeys: readonly string[];
  onSetField(path: YamlPath, value: YamlValue | undefined): void;
}

export function LinkEndFiltersEditor({ side, filters, partitionKeys, onSetField }: LinkEndFiltersEditorProps) {
  const sideTitle = side === 'from' ? 'From' : 'To';
  const filtersLabel = side === 'from' ? 'From filters' : 'To filters';
  const filtersObj: YamlObj = isObj(filters) ? filters : {};
  const entries = Object.entries(filtersObj);
  const options = useMemo(() => filterKeyOptions(partitionKeys), [partitionKeys]);

  const addFilter = () => {
    const chosenKey = options.find((opt) => !Object.hasOwn(filtersObj, opt)) ?? nextFallbackKey('filter', filtersObj);
    onSetField([side, 'filters', chosenKey], '1');
  };

  const renameFilter = (oldKey: string, nextKey: string) => {
    if (!nextKey || nextKey === oldKey || Object.hasOwn(filtersObj, nextKey)) return;
    const nextFilters: YamlObj = {};
    for (const [k, v] of Object.entries(filtersObj)) {
      nextFilters[k === oldKey ? nextKey : k] = v;
    }
    onSetField([side, 'filters'], nextFilters);
  };

  return (
    <div className="topo-end-filters" aria-label={filtersLabel}>
      <div className="topo-subhead">
        <span className="field-label">Filters</span>
        <Button className="btn-sm" onClick={addFilter}>+ Add filter</Button>
      </div>
      {entries.length > 0 && (
        <div className="topo-insp-grid filter">
          <span className="head">Key</span>
          <span className="head">Value / range</span>
          <span />
          {entries.map(([curKey, rawVal], i) => (
            <Fragment key={i}>
              <select
                aria-label={`${sideTitle} filter ${i + 1} key`}
                title={`${sideTitle} filter ${i + 1} key`}
                value={curKey}
                onChange={(ev) => renameFilter(curKey, ev.target.value)}
              >
                {!options.includes(curKey) && (
                  <option value={curKey}>{curKey ? `${curKey} (invalid)` : '—'}</option>
                )}
                {options.map((opt) => (
                  <option key={opt} value={opt} disabled={opt !== curKey && Object.hasOwn(filtersObj, opt)}>
                    {opt}
                  </option>
                ))}
              </select>
              <CommitInput
                value={scalarDisplay(rawVal)}
                label={`${sideTitle} filter ${i + 1} value`}
                placeholder="e.g. 2, 1-15, 1-3,7"
                accept={(v) => v.trim().length > 0}
                normalize={(v) => v.trim()}
                onCommit={(v) => onSetField([side, 'filters', curKey], v.trim())}
              />
              <Button
                className="btn-icon"
                variant="danger"
                aria-label={`Remove ${side} filter ${curKey}`}
                title={`Remove ${side} filter ${curKey}`}
                onClick={() => onSetField([side, 'filters', curKey], undefined)}
              >
                ✕
              </Button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

export function linkMapKeyGuidance(fromKey: string, toKey: string, hasRows: boolean): string | undefined {
  const fk = fromKey.trim();
  const tk = toKey.trim();
  const fromValid = keyVars(fk).length > 0;
  const toValid = keyVars(tk).length > 0;
  if (fromValid && toValid) return undefined;

  if (!fk && !tk) {
    return hasRows ? 'Map requires From key and To key.' : 'Set From key and To key to map partition values.';
  }
  if (!fk && toValid) {
    return hasRows
      ? 'Map requires From key and To key (From key is not set).'
      : 'Set From key to map partition values.';
  }
  if (fromValid && !tk) {
    return hasRows
      ? 'Map requires From key and To key (To key is not set).'
      : 'Set To key to map partition values.';
  }
  if (!fromValid && !toValid) {
    return hasRows
      ? 'Map requires ${partition} variables in From key and To key.'
      : 'Set ${partition} variables in From key and To key to map partition values.';
  }
  if (!fromValid) {
    return hasRows
      ? 'Map requires a ${partition} variable in From key.'
      : 'From key needs a ${partition} variable to map partition values.';
  }
  return hasRows
    ? 'Map requires a ${partition} variable in To key.'
    : 'To key needs a ${partition} variable to map partition values.';
}

export interface LinkMapEditorProps {
  map: YamlValue | undefined;
  fromKey?: string;
  toKey?: string;
  onSetField(path: YamlPath, value: YamlValue | undefined): void;
}

export function LinkMapEditor({ map, fromKey, toKey, onSetField }: LinkMapEditorProps) {
  const rows = Array.isArray(map) ? map : [];
  const keysProvided = fromKey !== undefined || toKey !== undefined;
  const guidance = keysProvided ? linkMapKeyGuidance(fromKey ?? '', toKey ?? '', rows.length > 0) : undefined;
  const canAddMapping = guidance === undefined;

  const addMapping = () => {
    if (!canAddMapping) return;
    const nextVal = String(rows.length + 1);
    onSetField(['map', rows.length], { from: [nextVal], to: nextVal });
  };

  return (
    <Section title="Map" actions={
      <Button className="btn-sm" disabled={!canAddMapping} title={guidance} onClick={addMapping}>
        + Add mapping
      </Button>
    }>
      {guidance && (
        <p className={rows.length > 0 ? 'warn topo-insp-note' : 'muted topo-insp-note'}>{guidance}</p>
      )}
      {rows.length > 0 && (
        <div className="topo-insp-grid map" aria-label="Link map">
          <span className="head">From</span>
          <span />
          <span className="head">To</span>
          <span />
          {rows.map((m, i) => {
            const obj = isObj(m) ? m : {};
            const fromVal = formatMapFromValues(obj.from);
            const toVal = scalarDisplay(obj.to);
            const fromIsStringList = Array.isArray(obj.from) && obj.from.every((x) => typeof x === 'string');
            const toIsString = typeof obj.to === 'string';
            return (
              <Fragment key={i}>
                <CommitInput
                  value={fromVal}
                  label={`Map ${i + 1} from`}
                  placeholder="e.g. 1, 5"
                  accept={(v) => parseMapFromValues(v).length > 0}
                  normalize={(v) => parseMapFromValues(v).join(', ')}
                  onCommit={(v) => {
                    const nextFrom = parseMapFromValues(v);
                    if (toIsString) onSetField(['map', i, 'from'], nextFrom);
                    else onSetField(['map', i], { from: nextFrom, to: toVal });
                  }}
                />
                <span className="topo-map-arrow" aria-hidden="true">→</span>
                <CommitInput
                  value={toVal}
                  label={`Map ${i + 1} to`}
                  placeholder="e.g. 1"
                  accept={(v) => v.trim().length > 0}
                  normalize={(v) => v.trim()}
                  onCommit={(v) => {
                    const nextTo = v.trim();
                    if (fromIsStringList) onSetField(['map', i, 'to'], nextTo);
                    else onSetField(['map', i], { from: parseMapFromValues(fromVal), to: nextTo });
                  }}
                />
                <Button
                  className="btn-icon"
                  variant="danger"
                  aria-label={`Remove mapping ${i + 1}`}
                  title={`Remove mapping ${i + 1}`}
                  onClick={() => onSetField(['map', i], undefined)}
                >
                  ✕
                </Button>
              </Fragment>
            );
          })}
        </div>
      )}
    </Section>
  );
}
