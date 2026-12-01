import { memo, useCallback, useMemo, useRef } from 'react';
import type { Library } from '../../domain/library/library';
import type { PropertyDef } from '../../domain/properties/types';
import type { VirtualTopo } from '../../domain/topo/virtual';
import {
  estimateTopoBom,
  topoBomColumns,
  unifiedTopoBomToCsv,
  withTopoBomPick,
  type PoolEstimate,
  type TopoBom,
  type TopoBomSettings,
} from '../../domain/topo/bom';
import { streamTopoConnectionsCsv } from '../../domain/topo/connections';
import { setLinkField } from '../../domain/topo/edit';
import { isPoolOpticValid, resolveEffectivePoolOptic, topoHardware, type GroupHardware } from '../../domain/topo/hardware';
import { parseYaml } from '../../domain/topo/yaml';
import { lineTotalW } from '../../domain/bom/types';
import { formatGbps, formatPower } from '../../domain/units';
import { downloadText, formatExportError, saveCsvStream } from '../../io/download';
import { useAppStore } from '../../state/store';
import { isTopoExportLocked, useTopoExport } from '../../state/topo-export';
import { BomTable } from '../../ui/bom-table';
import { Button } from '../../ui/button';
import { StatGrid } from '../../ui/stat-grid';
import { Section } from '../../ui/fields';
import { MemoTopoConnectionsSection } from './topo-connections';

interface Props {
  lib: Library;
  topo: VirtualTopo;
  hardware?: ReadonlyMap<string, GroupHardware>;
  /** Optional live YAML source text; used to check parseability and rewrite `topo[].cable` when `onSource` is provided. */
  source?: string;
  /** Explicit flag for whether the current YAML parses cleanly (overrides `source` parse check when provided). */
  yamlValid?: boolean;
  /** Callback to update a link spec's `Cable` (`topo[linkIndex].cable`). */
  onLinkCable?(linkIndex: number, cableId: string | undefined): void;
  /** Optional source setter convenience when `source` is passed directly. */
  onSource?(nextSource: string): void;
  settings: TopoBomSettings;
  onChange(settings: TopoBomSettings): void;
  /** File name stem of the CSV exports. */
  filename: string;
  /** Optional explicit pane height (px); when omitted, `.topo-bom` inherits `var(--topo-bom-h, 300px)`. */
  height?: number;
  /** Optional download handler forwarded to `Export BOM CSV` and `Export Connections CSV`. */
  download?(filename: string, text: string, mime?: string): void;
}

const fmt = (n: number) => n.toLocaleString('en-US');
/** A per-device figure, `≤ n` when devices of the group use fewer (uneven sets, filtered ends). */
const bound = (p: PoolEstimate, n: number) => `${p.exact ? '' : '≤ '}${fmt(n)}`;

/** Stem passed to `<BomTable filename={...}>` for `Device BOM`. */
export function deviceBomStem(filename: string): string {
  return `${filename}-device`;
}

function canParseTopoYaml(source: string): boolean {
  try {
    const parsed = parseYaml(source);
    return parsed === undefined || parsed === null || (typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

export interface TopoBomActionsProps {
  lib: Library;
  topo: VirtualTopo;
  hardware?: ReadonlyMap<string, GroupHardware>;
  bom: Pick<TopoBom, 'lines' | 'cableBom' | 'links'>;
  defs?: readonly PropertyDef[];
  filename: string;
  download?(filename: string, text: string, mime?: string): void;
  /** Active streaming export progress percentage (`0..100`), or `null`/`undefined` when idle. */
  exportingProgress?: number | null;
  /** Filename of the active export session, shown in the button tooltip while exporting. */
  exportingFilename?: string;
  /** Last non-abort export failure message, if any. */
  exportError?: string;
  /** Synchronous re-entrancy guard checked before React commits `exportingProgress`. */
  isExportLocked?(): boolean;
  /** Optional callback invoked as streaming export starts (`0..100`) and finishes (`null`). */
  onExportProgress?(progress: number | null): void;
  /** Optional session-level single-flight lifecycle hooks (`useTopoExport`). */
  beginExport?(filename: string): AbortController | undefined;
  updateExportProgress?(controller: AbortController, progress: number): void;
  failExport?(controller: AbortController, message: string): void;
  finishExport?(controller: AbortController): void;
  clearExportError?(): void;
  /** Optional error alert reporter (defaults to browser `alert(...)`, matching `useProjectFile`). */
  reportError?(message: string): void;
}

function defaultReportExportError(message: string): void {
  if (typeof alert === 'function') alert(message);
}

/** Human-readable reason `Export Connections CSV` is unavailable, or `undefined` when enabled. */
export function connectionsExportDisabledReason(totalLinks: number): string | undefined {
  if (totalLinks <= 0) return 'Define at least one link in topo to export connections.';
  return undefined;
}

/** Hook-free header action buttons for `Estimated BOM From Virtual Topo` (`Export BOM CSV` & `Export Connections CSV`). */
export function TopoBomActions({
  lib,
  topo,
  hardware,
  bom,
  defs = [],
  filename,
  download,
  exportingProgress,
  exportingFilename,
  exportError,
  isExportLocked,
  onExportProgress,
  beginExport,
  updateExportProgress,
  failExport,
  finishExport,
  clearExportError,
  reportError = defaultReportExportError,
}: TopoBomActionsProps) {
  const isExporting = typeof exportingProgress === 'number';
  const disabledReason = isExporting
    ? `Exporting ${exportingFilename ?? `${filename}-connections.csv`} (${exportingProgress}%)…`
    : connectionsExportDisabledReason(bom.links);

  const handleExportBom = () => {
    (download ?? downloadText)(`${filename}-bom.csv`, unifiedTopoBomToCsv(lib, bom, defs), 'text/csv');
  };

  const handleExportConnections = () => {
    if (bom.links <= 0 || isExporting || isExportLocked?.()) return;
    const resolvedHw = hardware ?? topoHardware(lib, topo);
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const outName = `${filename}-connections.csv`;
    const makeStream = () => streamTopoConnectionsCsv(lib, topo, { hardware: resolvedHw, cablePnByLink });

    if (download) {
      clearExportError?.();
      const decoder = new TextDecoder();
      const textParts: string[] = [];
      for (const { chunk } of makeStream()) {
        textParts.push(decoder.decode(chunk, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) textParts.push(tail);
      download(outName, textParts.join(''), 'text/csv');
      return;
    }

    let controller: AbortController | undefined;
    if (beginExport) {
      controller = beginExport(outName);
      if (!controller) return;
    } else {
      clearExportError?.();
    }
    onExportProgress?.(0);

    void saveCsvStream(
      outName,
      bom.links,
      makeStream,
      (written, total) => {
        const pct = total > 0 ? Math.min(100, Math.floor((written * 100) / total)) : 100;
        if (controller && updateExportProgress) updateExportProgress(controller, pct);
        onExportProgress?.(pct);
      },
      controller?.signal,
    )
      .catch((err: unknown) => {
        if (controller?.signal.aborted) return;
        const message = `Export Connections CSV failed: ${formatExportError(err)}`;
        if (controller && failExport) failExport(controller, message);
        reportError(message);
      })
      .finally(() => {
        if (controller && finishExport) finishExport(controller);
        onExportProgress?.(null);
      });
  };

  return (
    <div className="topo-bom-actions">
      {exportError && (
        <span className="topo-export-error" role="alert" title={exportError}>
          {exportError}
        </span>
      )}
      <Button onClick={handleExportBom}>Export BOM CSV</Button>
      <span className="topo-export-btn-wrap" title={disabledReason}>
        <Button
          disabled={bom.links <= 0 || isExporting}
          title={disabledReason}
          onClick={handleExportConnections}
        >
          {isExporting ? `Exporting Connections (${exportingProgress}%)…` : 'Export Connections CSV'}
        </Button>
      </span>
    </div>
  );
}

/**
 * Unified bottom pane under the virtual topology diagram (`Estimated BOM From Virtual Topo`):
 * 1. Header with unified `Export BOM CSV` (`<filename>-bom.csv`) and `Export Connections CSV` (`<filename>-connections.csv`)
 * 2. `StatGrid` (`Devices`, `Links`, `Optics`, `Cables`, `Typical power`)
 * 3. `Hardware per group`
 * 4. `Device BOM` (devices and optics)
 * 5. `Link BOM` (one row per `topo:` link spec with inline `Cable` & per-link `Vendor / Model (PN)` pickers)
 */
export const TopoBomPane = memo(function TopoBomPane({
  lib,
  topo,
  hardware,
  source,
  yamlValid,
  onLinkCable,
  onSource,
  settings,
  onChange,
  filename,
  height,
  download,
}: Props) {
  const defs = useAppStore((s) => s.project.propertyDefs);
  const exportingProgress = useTopoExport((s) => s.progress);
  const exportingFilename = useTopoExport((s) => s.filename);
  const exportError = useTopoExport((s) => s.error);
  const beginExport = useTopoExport((s) => s.begin);
  const updateExportProgress = useTopoExport((s) => s.updateProgress);
  const failExport = useTopoExport((s) => s.fail);
  const finishExport = useTopoExport((s) => s.finish);
  const clearExportError = useTopoExport((s) => s.clearError);

  const resolvedHw = useMemo(() => hardware ?? topoHardware(lib, topo), [hardware, lib, topo]);
  const bom = useMemo(() => estimateTopoBom(lib, topo, settings, resolvedHw), [lib, topo, settings, resolvedHw]);
  const columns = useMemo(() => topoBomColumns(defs), [defs]);
  const isYamlValid = useMemo(
    () => (yamlValid !== undefined ? yamlValid : source !== undefined ? canParseTopoYaml(source) : true),
    [yamlValid, source],
  );
  const devices = topo.groups.reduce((n, g) => n + g.count, 0);
  const optics = bom.lines.filter((l) => l.kind === 'optic').reduce((n, l) => n + l.qty, 0);
  const cables = bom.cableBom.reduce((n, r) => n + r.qty, 0);
  const power =
    bom.lines.reduce((w, l) => w + lineTotalW(l), 0) +
    bom.cableBom.reduce((w, r) => w + r.totalW, 0);
  const upperBound = bom.groups.some((g) => g.pools.some((p) => p.ports && !p.exact));
  const opticName = (id: string) => lib.optics.get(id)?.name ?? `${id} (unknown)`;
  const poolOpticInfo = (g: VirtualTopo['groups'][number], pool: string): { label: string; muted: boolean } => {
    const ghw = resolvedHw.get(g.name);
    const explicitId = g.poolOptics[pool];
    if (!explicitId) {
      const inherited = resolveEffectivePoolOptic(lib, g, pool, ghw);
      return inherited ? { label: inherited.name, muted: false } : { label: 'not set', muted: true };
    }
    const o = lib.optics.get(explicitId);
    if (!o) return { label: `${explicitId} (unknown)`, muted: false };
    return {
      label: isPoolOpticValid(lib, g, pool, ghw) ? o.name : `${o.name} (incompatible)`,
      muted: false,
    };
  };

  const pickCtxRef = useRef({ topo, settings, onChange });
  pickCtxRef.current = { topo, settings, onChange };
  const onPick = useCallback((key: string, itemId: string | undefined, cableId?: string) => {
    const { topo: curTopo, settings: curSettings, onChange: curOnChange } = pickCtxRef.current;
    curOnChange({ ...curSettings, items: withTopoBomPick(curTopo, curSettings.items, key, itemId, cableId) });
  }, []);

  const linkCableCtxRef = useRef({ isYamlValid, onLinkCable, source, onSource });
  linkCableCtxRef.current = { isYamlValid, onLinkCable, source, onSource };
  const handleLinkCable = useCallback((linkIndex: number, cableId: string | undefined) => {
    const { isYamlValid: valid, onLinkCable: cb, source: src, onSource: setSrc } = linkCableCtxRef.current;
    if (!valid) return;
    if (cb) {
      cb(linkIndex, cableId);
    } else if (src !== undefined && setSrc) {
      setSrc(setLinkField(src, linkIndex, ['cable'], cableId));
    }
  }, []);

  const itemsOf = useCallback((id: string) => lib.variants.of(id), [lib]);
  const onDevicePick = useCallback((key: string, itemId: string | undefined) => onPick(key, itemId), [onPick]);

  return (
    <section
      className="topo-bom"
      style={height !== undefined ? { height } : undefined}
      aria-label="Estimated BOM From Virtual Topo"
    >
      <div className="topo-bom-head">
        <h2>Estimated BOM From Virtual Topo</h2>
        <TopoBomActions
          lib={lib}
          topo={topo}
          hardware={resolvedHw}
          bom={bom}
          defs={defs}
          filename={filename}
          download={download}
          exportingProgress={exportingProgress}
          exportingFilename={exportingFilename}
          exportError={exportError}
          isExportLocked={isTopoExportLocked}
          beginExport={beginExport}
          updateExportProgress={updateExportProgress}
          failExport={failExport}
          finishExport={finishExport}
          clearExportError={clearExportError}
        />
      </div>
      <div className="topo-bom-body">
        <StatGrid stats={[
          { label: 'Devices', value: fmt(devices) },
          { label: 'Links', value: fmt(bom.links) },
          { label: 'Optics', value: fmt(optics) },
          { label: 'Cables', value: fmt(cables) },
          { label: 'Typical power', value: formatPower(power) },
        ]} />
        <Section title="Hardware per group">
          <div className="table-scroll">
            <table className="table topo-bom-hw">
              <thead>
                <tr>
                  <th>Group</th><th>Role</th><th className="num">Devices</th><th>Device type</th><th>Breakout profile</th><th>Pool</th><th className="num">Speed</th>
                  <th className="num">Ports / device</th><th className="num">Cages / device</th><th>Optic per cage</th><th className="num">Optics</th>
                </tr>
              </thead>
              <tbody>
                {bom.groups.map(({ group: g, deviceId, profileName, pools, lasers }) => {
                  type HwRow = { kind: 'pool'; p: PoolEstimate } | { kind: 'laser'; groupId: string; opticId: string; perDevice: number; total: number } | undefined;
                  const subRows: HwRow[] = [
                    ...pools.map((p): HwRow => ({ kind: 'pool', p })),
                    ...(lasers ?? []).map((l): HwRow => ({ kind: 'laser', ...l })),
                  ];
                  const rows: HwRow[] = subRows.length ? subRows : [undefined];
                  const device = lib.devices.get(deviceId);
                  return rows.map((row, i) => (
                    <tr key={`${g.name}\u0000${row?.kind === 'pool' ? `p:${row.p.pool}` : row?.kind === 'laser' ? `l:${row.groupId}:${row.opticId}` : ''}`}>
                      {i === 0 && (
                        <>
                          <td rowSpan={rows.length}>{g.name}</td>
                          <td rowSpan={rows.length}>{g.role}</td>
                          <td rowSpan={rows.length} className="num">{fmt(g.count)}</td>
                          <td rowSpan={rows.length} className={device ? undefined : 'muted'} title={device?.id}>
                            {device ? device.name : g.deviceType ? `${g.deviceType} (unknown)` : 'no device_type'}
                          </td>
                          <td rowSpan={rows.length} className={profileName ? undefined : 'muted'}>{profileName ?? (device && Object.keys(g.poolNames).length ? 'none fits' : '')}</td>
                        </>
                      )}
                      {row?.kind === 'pool' ? (() => {
                        const optic = poolOpticInfo(g, row.p.pool);
                        return (
                          <>
                            <td>{row.p.pool}</td>
                            <td className="num">{row.p.speedGbps ? formatGbps(row.p.speedGbps) : ''}</td>
                            <td className="num">{bound(row.p, row.p.ports)}</td>
                            <td className="num">{bound(row.p, row.p.cages)}</td>
                            <td className={optic.muted ? 'muted' : undefined}>{optic.label}</td>
                            <td className="num">{row.p.optics.length ? row.p.optics.map((o) => `${row.p.exact ? '' : '≤ '}${fmt(o.total)}`).join(', ') : ''}</td>
                          </>
                        );
                      })() : row?.kind === 'laser' ? (
                        <>
                          <td>{row.groupId}</td>
                          <td className="num" />
                          <td className="num">{fmt(row.perDevice)}</td>
                          <td className="num">{fmt(row.perDevice)}</td>
                          <td>{opticName(row.opticId)}</td>
                          <td className="num">{fmt(row.total)}</td>
                        </>
                      ) : <td colSpan={6} className="muted">no port pools</td>}
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>
          {upperBound && (
            <p className="muted">≤: devices of uneven sets or filtered link ends use fewer ports; counted at the largest set's need (the port grid's fill).</p>
          )}
        </Section>
        <Section title="Device BOM">
          <BomTable
            lines={bom.lines}
            filename={deviceBomStem(filename)}
            columns={columns}
            itemsOf={itemsOf}
            onPick={onDevicePick}
            download={download}
            showExport={false}
          />
        </Section>
        <MemoTopoConnectionsSection
          lib={lib}
          topo={topo}
          hardware={resolvedHw}
          totalLinks={bom.links}
          cableBom={bom.cableBom}
          filename={filename}
          defs={defs}
          yamlValid={isYamlValid}
          onLinkCable={handleLinkCable}
          onPick={onPick}
          download={download}
        />
        <p className="muted">
          Cables: per link spec, the cable the link sets — over the links one cable carries. Cable lengths, fiber
          housings, trunks, racks and power distribution depend on the DC layout and are not estimated.
        </p>
      </div>
    </section>
  );
});
