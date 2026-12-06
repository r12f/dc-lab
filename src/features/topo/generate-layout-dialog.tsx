import { useMemo, useRef, useState } from 'react';
import type { RackDesign } from '../../domain/design/types';
import { slugify, uniqueId } from '../../domain/ids';
import {
  synthesizeDcLayoutFromTopo,
  type DcFloorplanSpec,
  type SynthesizedDcLayoutResult,
} from '../../domain/layout/from-topo';
import type { DcLayout } from '../../domain/layout/types';
import type { Library } from '../../domain/library/library';
import { setDcField, setPhysicalTopoSections, type DcField } from '../../domain/topo/edit';
import { topologyName, type Topology, type VirtualTopo } from '../../domain/topo/virtual';
import { Button } from '../../ui/button';
import { useEscapeLayer } from '../../ui/escape-layer';
import { Field, Section } from '../../ui/fields';
import { StatGrid, WarningList } from '../../ui/stat-grid';

export interface BuildGeneratedLayoutCommitOptions {
  topo: Pick<Topology, 'source'> & { id?: string };
  virtual: VirtualTopo;
  lib: Library;
  rackDesigns: readonly RackDesign[];
  existingLayouts: readonly DcLayout[];
  layoutName: string;
  dcSpec?: DcFloorplanSpec;
  preview?: SynthesizedDcLayoutResult;
  writeBackDeviceLabels?: boolean;
}

export interface GeneratedLayoutCommit {
  layout: DcLayout;
  nextSource: string;
  replacedExisting: boolean;
  synthesis: SynthesizedDcLayoutResult;
}

function parsePositiveIntDraft(raw: string): { ok: boolean; value?: number } {
  const t = raw.trim();
  if (!t) return { ok: true, value: undefined };
  if (!/^\d+$/.test(t)) return { ok: false };
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= 1 ? { ok: true, value: n } : { ok: false };
}

function parsePositiveNumberDraft(raw: string): { ok: boolean; value?: number } {
  const t = raw.trim();
  if (!t) return { ok: true, value: undefined };
  if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false };
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? { ok: true, value: n } : { ok: false };
}

function formatPreviewKw(kw: number): string {
  return (Math.round(kw * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatPreviewTiles(tiles: number): string {
  return (Math.round(tiles * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * Builds the `DcLayout` and updated topology YAML source (`dc:` + `device_labels:` + `mapping:`),
 * preserving an existing layout's `id` when `layoutName.trim()` matches an existing layout.
 */
export function buildGeneratedLayoutCommit(opts: BuildGeneratedLayoutCommitOptions): GeneratedLayoutCommit {
  const trimmedName =
    opts.layoutName.trim() ||
    topologyName(opts.topo.source).trim() ||
    opts.virtual.name.trim() ||
    'Generated layout';
  const existing = opts.existingLayouts.find((l) => l.name.trim() === trimmedName);
  const layoutId = existing
    ? existing.id
    : uniqueId(
        slugify(trimmedName),
        opts.existingLayouts.map((x) => x.id),
      );

  const yamlDc = opts.virtual.dc;
  const requestedDc: DcFloorplanSpec | undefined =
    opts.dcSpec !== undefined
      ? opts.dcSpec
      : yamlDc !== undefined
        ? { ...yamlDc }
        : undefined;

  const synthesis =
    opts.preview ??
    synthesizeDcLayoutFromTopo({
      topo: opts.virtual,
      rackDesigns: opts.rackDesigns,
      lib: opts.lib,
      layoutId,
      layoutName: trimmedName,
      dcSpec: requestedDc,
    });

  const layout: DcLayout = {
    ...synthesis.layout,
    id: layoutId,
    name: trimmedName,
  };

  const eff = synthesis.effectiveDcSpec;
  let nextSource = opts.topo.source;
  if (
    opts.writeBackDeviceLabels !== false &&
    synthesis.problems.length === 0 &&
    synthesis.layout.assignments.length > 0
  ) {
    const forceClear = opts.virtual.problems.length > 0;
    const hasGrid = requestedDc?.coloRows !== undefined && requestedDc?.coloColumns !== undefined;
    const dcFields: readonly {
      readonly yamlKey: DcField;
      readonly prev: number | undefined;
      readonly next: number | undefined;
    }[] = [
      {
        yamlKey: 'colo_rows',
        prev: yamlDc?.coloRows,
        next: hasGrid ? eff.coloRows : undefined,
      },
      {
        yamlKey: 'colo_columns',
        prev: yamlDc?.coloColumns,
        next: hasGrid ? eff.coloColumns : undefined,
      },
      {
        yamlKey: 'colo_power_kw',
        prev: yamlDc?.coloPowerKw,
        next: requestedDc?.coloPowerKw !== undefined ? eff.coloPowerKw : undefined,
      },
      {
        yamlKey: 'row_blocks',
        prev: yamlDc?.rowBlocks,
        next: requestedDc?.rowBlocks !== undefined ? eff.rowBlocks : undefined,
      },
      {
        yamlKey: 'rows_per_block',
        prev: yamlDc?.rowsPerBlock,
        next: requestedDc?.rowsPerBlock !== undefined ? eff.rowsPerBlock : undefined,
      },
      {
        yamlKey: 'tiles_per_row',
        prev: yamlDc?.tilesPerRow,
        next: requestedDc?.tilesPerRow !== undefined ? eff.tilesPerRow : undefined,
      },
      {
        yamlKey: 'row_power_kw',
        prev: yamlDc?.rowPowerKw,
        next: requestedDc?.rowPowerKw !== undefined ? eff.rowPowerKw : undefined,
      },
    ];
    for (const f of dcFields) {
      if (f.next !== undefined && f.next !== f.prev) {
        nextSource = setDcField(nextSource, f.yamlKey, f.next);
      }
    }
    for (const f of dcFields) {
      if (f.next === undefined && (f.prev !== undefined || forceClear)) {
        nextSource = setDcField(nextSource, f.yamlKey, undefined);
      }
    }
    nextSource = setPhysicalTopoSections(nextSource, {
      deviceLabels: synthesis.deviceLabels,
      mapping: synthesis.mapping,
    });
  }

  return {
    layout,
    nextSource,
    replacedExisting: Boolean(existing),
    synthesis,
  };
}

export interface GenerateLayoutDialogProps {
  topo: Topology;
  virtual: VirtualTopo;
  lib: Library;
  rackDesigns: readonly RackDesign[];
  existingLayouts: readonly DcLayout[];
  onCancel(): void;
  onConfirm(commit: GeneratedLayoutCommit): void;
}

export function GenerateLayoutDialog({
  topo,
  virtual,
  lib,
  rackDesigns,
  existingLayouts,
  onCancel,
  onConfirm,
}: GenerateLayoutDialogProps) {
  const initialInputColoRows = virtual.dc?.coloRows;
  const initialInputColoColumns = virtual.dc?.coloColumns;
  const initialSynthesis = useMemo(
    () =>
      synthesizeDcLayoutFromTopo({
        topo: virtual,
        rackDesigns,
        lib,
        dcSpec: virtual.dc ? { ...virtual.dc } : undefined,
      }),
    [virtual, rackDesigns, lib],
  );
  const initialInputColoPowerKw = virtual.dc?.coloPowerKw;
  const initialInputRowBlocks = virtual.dc?.rowBlocks;
  const initialInputRowsPerBlock = virtual.dc?.rowsPerBlock;
  const initialInputTilesPerRow = virtual.dc?.tilesPerRow;
  const initialInputRowPowerKw = virtual.dc?.rowPowerKw;

  const [layoutName, setLayoutName] = useState(() => topologyName(topo.source) || topo.id);
  const [writeBackDeviceLabels, setWriteBackDeviceLabels] = useState(true);
  const [confirmedOverwriteId, setConfirmedOverwriteId] = useState<string | undefined>(undefined);
  const [coloRowsRaw, setColoRowsRaw] = useState(() =>
    initialInputColoRows !== undefined ? String(initialInputColoRows) : '',
  );
  const [coloColumnsRaw, setColoColumnsRaw] = useState(() =>
    initialInputColoColumns !== undefined ? String(initialInputColoColumns) : '',
  );
  const [coloPowerKwRaw, setColoPowerKwRaw] = useState(() =>
    initialInputColoPowerKw !== undefined ? String(initialInputColoPowerKw) : '',
  );
  const [rowBlocksRaw, setRowBlocksRaw] = useState(() =>
    initialInputRowBlocks !== undefined ? String(initialInputRowBlocks) : '',
  );
  const [rowsPerBlockRaw, setRowsPerBlockRaw] = useState(() =>
    initialInputRowsPerBlock !== undefined ? String(initialInputRowsPerBlock) : '',
  );
  const [tilesPerRowRaw, setTilesPerRowRaw] = useState(() =>
    initialInputTilesPerRow !== undefined ? String(initialInputTilesPerRow) : '',
  );
  const [rowPowerKwRaw, setRowPowerKwRaw] = useState(() =>
    initialInputRowPowerKw !== undefined ? String(initialInputRowPowerKw) : '',
  );

  useEscapeLayer('dialog', true, () => {
    onCancel();
  });

  const parsedColoRows = parsePositiveIntDraft(coloRowsRaw);
  const parsedColoColumns = parsePositiveIntDraft(coloColumnsRaw);
  const parsedColoPowerKw = parsePositiveNumberDraft(coloPowerKwRaw);
  const parsedRowBlocks = parsePositiveIntDraft(rowBlocksRaw);
  const parsedRowsPerBlock = parsePositiveIntDraft(rowsPerBlockRaw);
  const parsedTilesPerRow = parsePositiveIntDraft(tilesPerRowRaw);
  const parsedRowPowerKw = parsePositiveNumberDraft(rowPowerKwRaw);
  const dcInputsValid =
    parsedColoRows.ok &&
    parsedColoColumns.ok &&
    parsedColoPowerKw.ok &&
    parsedRowBlocks.ok &&
    parsedRowsPerBlock.ok &&
    parsedTilesPerRow.ok &&
    parsedRowPowerKw.ok;

  const hasColoGrid = parsedColoRows.value !== undefined || parsedColoColumns.value !== undefined;
  const coloRows = hasColoGrid ? (parsedColoRows.value ?? 1) : undefined;
  const coloColumns = hasColoGrid ? (parsedColoColumns.value ?? 1) : undefined;

  const dcSpec: DcFloorplanSpec = useMemo(
    () => ({
      ...(virtual.dc?.id !== undefined ? { id: virtual.dc.id } : {}),
      ...(coloRows !== undefined ? { coloRows } : {}),
      ...(coloColumns !== undefined ? { coloColumns } : {}),
      ...(parsedColoPowerKw.value !== undefined ? { coloPowerKw: parsedColoPowerKw.value } : {}),
      ...(parsedRowBlocks.value !== undefined ? { rowBlocks: parsedRowBlocks.value } : {}),
      ...(parsedRowsPerBlock.value !== undefined ? { rowsPerBlock: parsedRowsPerBlock.value } : {}),
      ...(parsedTilesPerRow.value !== undefined ? { tilesPerRow: parsedTilesPerRow.value } : {}),
      ...(parsedRowPowerKw.value !== undefined ? { rowPowerKw: parsedRowPowerKw.value } : {}),
    }),
    [
      virtual.dc?.id,
      coloRows,
      coloColumns,
      parsedColoPowerKw.value,
      parsedRowBlocks.value,
      parsedRowsPerBlock.value,
      parsedTilesPerRow.value,
      parsedRowPowerKw.value,
    ],
  );

  const topoDisplayName = topologyName(topo.source);
  const trimmedName = layoutName.trim();
  const existingMatch = existingLayouts.find((l) => l.name.trim() === trimmedName);
  const targetLayoutId = existingMatch
    ? existingMatch.id
    : uniqueId(
        slugify(trimmedName || topoDisplayName || topo.id || 'layout'),
        existingLayouts.map((x) => x.id),
      );

  const lastValidSynthesisRef = useRef<SynthesizedDcLayoutResult>(initialSynthesis);
  const coreSynthesis = useMemo(() => {
    if (!dcInputsValid) {
      return lastValidSynthesisRef.current;
    }
    const matchesInitial =
      dcSpec.id === virtual.dc?.id &&
      dcSpec.coloRows === initialInputColoRows &&
      dcSpec.coloColumns === initialInputColoColumns &&
      dcSpec.coloPowerKw === initialInputColoPowerKw &&
      dcSpec.rowBlocks === initialInputRowBlocks &&
      dcSpec.rowsPerBlock === initialInputRowsPerBlock &&
      dcSpec.tilesPerRow === initialInputTilesPerRow &&
      dcSpec.rowPowerKw === initialInputRowPowerKw;
    const res = matchesInitial
      ? initialSynthesis
      : synthesizeDcLayoutFromTopo({
          topo: virtual,
          rackDesigns,
          lib,
          dcSpec,
        });
    lastValidSynthesisRef.current = res;
    return res;
  }, [
    dcInputsValid,
    initialSynthesis,
    initialInputColoRows,
    initialInputColoColumns,
    initialInputColoPowerKw,
    initialInputRowBlocks,
    initialInputRowsPerBlock,
    initialInputTilesPerRow,
    initialInputRowPowerKw,
    virtual,
    rackDesigns,
    lib,
    dcSpec,
  ]);

  const preview = useMemo<SynthesizedDcLayoutResult>(
    () => ({
      ...coreSynthesis,
      layout: {
        ...coreSynthesis.layout,
        id: targetLayoutId,
        name: (trimmedName || topoDisplayName).trim() || 'Generated layout',
      },
    }),
    [coreSynthesis, targetLayoutId, trimmedName, topoDisplayName],
  );

  const hasProblems = preview.problems.length > 0;
  const hasAnyMappedGroup = preview.groupPlans.some((g) => g.rackCount > 0);
  const hasMappedRacks = preview.layout.assignments.length > 0;
  const confirmOverwrite = existingMatch ? confirmedOverwriteId === existingMatch.id : false;
  const canSubmit =
    trimmedName.length > 0 &&
    dcInputsValid &&
    !hasProblems &&
    hasMappedRacks &&
    (!existingMatch || confirmOverwrite);

  const submit = () => {
    if (!canSubmit) return;
    onConfirm(
      buildGeneratedLayoutCommit({
        topo,
        virtual,
        lib,
        rackDesigns,
        existingLayouts,
        layoutName: trimmedName,
        dcSpec,
        preview,
        writeBackDeviceLabels,
      }),
    );
  };

  const previewColo = preview.layout.colos[0];
  const roomW = ((previewColo?.room.widthMm ?? 0) / 1000).toFixed(1);
  const roomD = ((previewColo?.room.depthMm ?? 0) / 1000).toFixed(1);
  const rowsPerColo = preview.effectiveDcSpec.rowBlocks * preview.effectiveDcSpec.rowsPerBlock;
  const hallSizeValue = hasProblems
    ? '—'
    : preview.layout.colos.length > 1
      ? `${preview.layout.colos.length} colos × ${roomW} × ${roomD} m (${rowsPerColo} rows · ${preview.effectiveDcSpec.tilesPerRow} tiles/row)`
      : `${roomW} × ${roomD} m (${rowsPerColo} rows · ${preview.effectiveDcSpec.tilesPerRow} tiles/row)`;

  const coloTotals = useMemo(() => {
    let stamps = 0;
    let racks = 0;
    let typicalW = 0;
    let budgetW = 0;
    let hasBudget = false;
    let tilesUsed = 0;
    let totalTiles = 0;
    let emptyRows = 0;
    for (const c of preview.coloSummaries) {
      stamps += c.stampCount;
      racks += c.rackCount;
      typicalW += c.typicalW;
      if (c.powerBudgetKw !== undefined) {
        hasBudget = true;
        budgetW += c.powerBudgetKw * 1000;
      }
      tilesUsed += c.tilesUsed;
      totalTiles += c.totalTiles;
      emptyRows += c.emptyRows;
    }
    return {
      stamps,
      racks,
      rackPowerKw: typicalW / 1000,
      powerBudgetKw: hasBudget ? budgetW / 1000 : undefined,
      sparePowerKw: hasBudget ? (budgetW - typicalW) / 1000 : undefined,
      tilesUsed,
      totalTiles,
      emptyRows,
    };
  }, [preview.coloSummaries]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="generate-layout-title">
        <header className="modal-head">
          <h2 id="generate-layout-title">Generate DC Layout</h2>
          <Button className="btn-icon" aria-label="Close" title="Close (Esc)" onClick={onCancel}>
            ✕
          </Button>
        </header>

        <div className="modal-body">
          <Field label="Layout name">
            <input
              aria-label="Layout name"
              value={layoutName}
              placeholder="Enter layout name"
              onChange={(e) => setLayoutName(e.target.value)}
            />
          </Field>
          {!trimmedName && <p className="warn">Layout name is required.</p>}
          {trimmedName && existingMatch && (
            <div className="modal-overwrite-warn">
              <p className="warn">
                {`A layout named "${existingMatch.name}" (${existingMatch.id}) already exists; change the name to create a separate layout or confirm replacement below.`}
              </p>
              <label className="checkbox" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  aria-label="Confirm overwrite existing layout"
                  checked={confirmOverwrite}
                  onChange={(e) => setConfirmedOverwriteId(e.target.checked ? existingMatch.id : undefined)}
                />
                <span>{`Overwrite existing layout "${existingMatch.name}"`}</span>
              </label>
            </div>
          )}

          <Section title="DC floorplan parameters">
            <p className="muted" style={{ margin: '0 0 8px' }}>
              Colo rows × Colo columns defaults to 1 × 1 when blank; leave row fields blank to auto-size from rack count and power.
            </p>
            <div className="row3" style={{ marginBottom: 6 }}>
              <Field label="Colo rows">
                <input
                  aria-label="Dialog colo rows"
                  inputMode="numeric"
                  placeholder="1"
                  value={coloRowsRaw}
                  onChange={(e) => setColoRowsRaw(e.target.value)}
                />
              </Field>
              <Field label="Colo columns">
                <input
                  aria-label="Dialog colo columns"
                  inputMode="numeric"
                  placeholder="1"
                  value={coloColumnsRaw}
                  onChange={(e) => setColoColumnsRaw(e.target.value)}
                />
              </Field>
              <Field label="Colo power (kW)">
                <input
                  aria-label="Dialog colo power (kW)"
                  inputMode="decimal"
                  placeholder="no limit"
                  value={coloPowerKwRaw}
                  onChange={(e) => setColoPowerKwRaw(e.target.value)}
                />
              </Field>
            </div>
            <div className="row4">
              <Field label="Row blocks">
                <input
                  aria-label="Dialog row blocks"
                  inputMode="numeric"
                  placeholder="auto"
                  value={rowBlocksRaw}
                  onChange={(e) => setRowBlocksRaw(e.target.value)}
                />
              </Field>
              <Field label="Rows / block">
                <input
                  aria-label="Dialog rows per block"
                  inputMode="numeric"
                  placeholder="auto"
                  value={rowsPerBlockRaw}
                  onChange={(e) => setRowsPerBlockRaw(e.target.value)}
                />
              </Field>
              <Field label="Tiles / row">
                <input
                  aria-label="Dialog tiles per row"
                  inputMode="numeric"
                  placeholder="auto"
                  value={tilesPerRowRaw}
                  onChange={(e) => setTilesPerRowRaw(e.target.value)}
                />
              </Field>
              <Field label="Row power (kW)">
                <input
                  aria-label="Dialog row power (kW)"
                  inputMode="decimal"
                  placeholder="auto"
                  value={rowPowerKwRaw}
                  onChange={(e) => setRowPowerKwRaw(e.target.value)}
                />
              </Field>
            </div>
            {!dcInputsValid && (
              <p className="warn">
                Colo rows, Colo columns, Row blocks, Rows / block, and Tiles / row must be positive integers; Colo power (kW) and Row power (kW) must be positive.
              </p>
            )}
          </Section>

          <Section title="Preview">
            <WarningList warnings={[...preview.problems, ...preview.warnings]} />
            <StatGrid
              stats={[
                {
                  label: 'Total racks',
                  value: preview.layout.assignments.length.toLocaleString('en-US'),
                  warn: hasProblems || !hasMappedRacks,
                },
                {
                  label: 'Hall size',
                  value: hallSizeValue,
                  warn: hasProblems,
                },
                { label: 'Avg cable length', value: `${preview.averageCableLengthM.toFixed(1)} m` },
                { label: 'Cross-rack cables', value: preview.cableStats.crossRackCables.toLocaleString('en-US') },
              ]}
            />
            {preview.coloSummaries.length > 0 && (
              <div className="inspector-table-scroll">
                <table className="table" aria-label="Per-colo layout preview">
                  <thead>
                    <tr>
                      <th>Colo</th>
                      <th className="num">Stamps</th>
                      <th className="num">Racks</th>
                      <th className="num">Rack power / budget</th>
                      <th className="num">Spare kW</th>
                      <th className="num">Tiles used / total</th>
                      <th className="num">Empty rows</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.coloSummaries.map((c) => {
                      const overPower = c.powerBudgetKw !== undefined && c.typicalW > c.powerBudgetKw * 1000 + 1e-6;
                      return (
                        <tr key={c.coloId} className={overPower ? 'warn' : ''}>
                          <td>
                            <b>{c.name}</b>
                          </td>
                          <td className="num">{c.stampCount.toLocaleString('en-US')}</td>
                          <td className="num">{c.rackCount.toLocaleString('en-US')}</td>
                          <td className="num">
                            {c.powerBudgetKw !== undefined
                              ? `${formatPreviewKw(c.rackPowerKw)} / ${formatPreviewKw(c.powerBudgetKw)} kW`
                              : `${formatPreviewKw(c.rackPowerKw)} kW`}
                          </td>
                          <td className="num">
                            {c.sparePowerKw !== undefined ? `${formatPreviewKw(c.sparePowerKw)} kW` : '—'}
                          </td>
                          <td className="num">{`${formatPreviewTiles(c.tilesUsed)} / ${c.totalTiles.toLocaleString('en-US')}`}</td>
                          <td className="num">{c.emptyRows.toLocaleString('en-US')}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>
                        {`Total (${preview.coloSummaries.length.toLocaleString('en-US')} ${preview.coloSummaries.length === 1 ? 'colo' : 'colos'})`}
                      </td>
                      <td className="num">{coloTotals.stamps.toLocaleString('en-US')}</td>
                      <td className="num">{coloTotals.racks.toLocaleString('en-US')}</td>
                      <td className="num">
                        {coloTotals.powerBudgetKw !== undefined
                          ? `${formatPreviewKw(coloTotals.rackPowerKw)} / ${formatPreviewKw(coloTotals.powerBudgetKw)} kW`
                          : `${formatPreviewKw(coloTotals.rackPowerKw)} kW`}
                      </td>
                      <td className="num">
                        {coloTotals.sparePowerKw !== undefined ? `${formatPreviewKw(coloTotals.sparePowerKw)} kW` : '—'}
                      </td>
                      <td className="num">{`${formatPreviewTiles(coloTotals.tilesUsed)} / ${coloTotals.totalTiles.toLocaleString('en-US')}`}</td>
                      <td className="num">{coloTotals.emptyRows.toLocaleString('en-US')}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Group</th>
                    <th>Rack design</th>
                    <th className="num">Devices → Racks</th>
                    <th className="num">Spare slots</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.groupPlans.map((g) => (
                    <tr key={g.group} className={g.designId ? '' : 'warn'}>
                      <td>
                        <b>{g.group}</b> <span className="muted">({g.role})</span>
                      </td>
                      <td>
                        {g.designId ? (
                          <>
                            {g.designName ?? g.designId}
                            {g.sharedDesign && (
                              <span className="badge" style={{ marginLeft: 6 }}>
                                {`Shared (${g.coLocatedGroups.join(' + ')})`}
                              </span>
                            )}
                          </>
                        ) : (
                          'Unmapped (no matching rack design)'
                        )}
                      </td>
                      <td className="num">
                        {`${g.deviceCount.toLocaleString('en-US')} → ${g.rackCount.toLocaleString('en-US')} rack${g.rackCount === 1 ? '' : 's'}`}
                      </td>
                      <td className="num">{g.spareSlots > 0 ? `${g.spareSlots} spare` : '0'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!hasAnyMappedGroup && (
              <p className="warn">
                Cannot generate an empty layout: map at least one device set group to an IT rack design in Rack Designer first.
              </p>
            )}
            <label className="checkbox" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                aria-label="Write back device_labels"
                checked={writeBackDeviceLabels}
                onChange={(e) => setWriteBackDeviceLabels(e.target.checked)}
              />
              <span>
                Write back <code>dc:</code>, <code>device_labels:</code>, and <code>mapping:</code> to topology YAML
              </span>
            </label>
          </Section>
        </div>

        <footer className="modal-foot">
          <Button onClick={onCancel}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!canSubmit}
            title={
              !hasAnyMappedGroup
                ? 'Map at least one device set group to an IT rack design first'
                : hasProblems
                  ? preview.problems[0]
                  : undefined
            }
            onClick={submit}
          >
            {existingMatch ? 'Replace Layout' : 'Generate'}
          </Button>
        </footer>
      </div>
    </div>
  );
}
