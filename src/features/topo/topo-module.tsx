import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useAppStore } from '../../state/store';
import { useLibrary } from '../../state/use-library';
import { usePreferences } from '../../state/preferences';
import { slugify, uniqueId } from '../../domain/ids';
import { ModuleLayout } from '../../ui/module-layout';
import { Sidebar } from '../../ui/sidebar';
import { CanvasFrame, EmptyCanvas } from '../../ui/canvas-frame';
import { Splitter } from '../../ui/splitter';
import { TOPOLOGY_SCHEMA, parseVirtual, type Problem, type Topology, type VirtualTopo } from '../../domain/topo/virtual';
import {
  DEFAULT_OPTIONS,
  layoutDiagram,
  renamePartitionInOptions,
  type DiagramOptions,
  type DiagramView,
} from '../../domain/topo/diagram';
import { parseTopoLinkNames, reconcileTopoBomItems, type TopoBomSettings } from '../../domain/topo/bom';
import { hardwareProblems, topoHardware } from '../../domain/topo/hardware';
import { deviceIdProblems } from '../../domain/topo/devices';
import { addGroup, addLink, newGroupName, newLinkName, setDcField, setDcId, setLinkField } from '../../domain/topo/edit';
import { parseYaml, type YamlValue } from '../../domain/topo/yaml';
import { Field } from '../../ui/fields';
import { Button } from '../../ui/button';
import { useTraces } from '../../state/traces';
import { DiagramMenu } from './diagram-menu';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { TopoEditor } from './topo-editor';
import { TopoDiagramView } from './topo-diagram';
import { TopoBomPane } from './topo-bom';
import { Draft, TopoInspector, type TopoSelection } from './topo-inspector';
import { TopoNewMenu } from './topo-new-menu';
import { GenerateLayoutDialog, type GeneratedLayoutCommit } from './generate-layout-dialog';

export const CODE_WIDTH_DEFAULT = 560;
export const CODE_WIDTH_MIN = 240;
export const CODE_WIDTH_MAX = 1600;
export const BOM_HEIGHT_DEFAULT = 300;
export const BOM_HEIGHT_MIN = 60;
export const BOM_HEIGHT_MAX = 1200;

export function clampCodeWidth(px: number): number {
  return Math.max(CODE_WIDTH_MIN, Math.min(CODE_WIDTH_MAX, Math.round(px)));
}

export function clampBomHeight(px: number): number {
  return Math.max(BOM_HEIGHT_MIN, Math.min(BOM_HEIGHT_MAX, Math.round(px)));
}

/** BOM settings of a topology that has none (stable, so the estimate is not recomputed every render). */
const NO_BOM: TopoBomSettings = {};
const EMPTY_VIEW: DiagramView = {};

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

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

/** A view with a renamed group's moved / collapsed state under its new name. */
function renameInView(view: DiagramView | undefined, from: string, to: string): DiagramView | undefined {
  if (!view) return view;
  const rename = (k: string) => (k === from ? to : k);
  return {
    ...view,
    ...(view.offsets ? { offsets: Object.fromEntries(Object.entries(view.offsets).map(([k, v]) => [rename(k), v])) } : {}),
    ...(view.collapsed ? { collapsed: view.collapsed.map(rename) } : {}),
  };
}

interface TopoCodePaneProps {
  codeHidden: boolean;
  source: string;
  problems: Problem[];
  onChange(next: string): void;
  onHide(): void;
}

const TopoCodePane = memo(function TopoCodePane({ codeHidden, source, problems, onChange, onHide }: TopoCodePaneProps) {
  return (
    <div className="pane-wrap" hidden={codeHidden}>
      <TopoEditor value={source} problems={problems} onChange={onChange} />
      <button
        type="button"
        className="pane-toggle pane-toggle-left"
        title="Hide the code"
        aria-label="Hide the code"
        onClick={onHide}
      >
        «
      </button>
    </div>
  );
});

export function applyGeneratedLayoutToStore(topoId: string, commit: GeneratedLayoutCommit): void {
  if (commit.replacedExisting) {
    useTraces.getState().removeLayout(commit.layout.id);
  }
  useTraces.getState().open(undefined);
  const store = useAppStore.getState();
  store.upsert('layouts', commit.layout);
  store.update('topologies', topoId, (t) => ({ ...t, source: commit.nextSource }));
  store.select('layout', commit.layout.id);
  store.setTab('layout');
}

export interface TopoDiagramPaneProps {
  topoId: string;
  topoName: string;
  virtual: VirtualTopo;
  diagram: ReturnType<typeof layoutDiagram>;
  options: DiagramOptions;
  view: DiagramView | undefined;
  selection: TopoSelection | undefined;
  canLink: boolean;
  yamlValid: boolean;
  generateDisabledReason?: string;
  onAdd(kind: 'group' | 'link'): void;
  onGenerateLayout(): void;
  onOptionsChange(next: DiagramOptions): void;
  onResetView?(): void;
  onViewChange(next: DiagramView): void;
  onSelect(sel: TopoSelection | undefined): void;
}

export const TopoDiagramPane = memo(function TopoDiagramPane({
  topoId,
  topoName,
  virtual,
  diagram,
  options,
  view,
  selection,
  canLink,
  yamlValid,
  generateDisabledReason,
  onAdd,
  onGenerateLayout,
  onOptionsChange,
  onResetView,
  onViewChange,
  onSelect,
}: TopoDiagramPaneProps) {
  return (
    <CanvasFrame
      title={`${topoName} — virtual topology`}
      exportName={`${topoId}-virtual`}
      fitKey={`${topoId}:${diagram.width}`}
      toolbar={
        <>
          <TopoNewMenu onAdd={onAdd} canLink={canLink} disabled={yamlValid ? undefined : 'Fix the YAML problems first'} />
          <Button
            disabled={Boolean(generateDisabledReason)}
            title={
              generateDisabledReason ??
              'Generate an optimized DC Layout and write device_labels and mapping back to the YAML'
            }
            onClick={onGenerateLayout}
          >
            Generate Layout
          </Button>
          <span className="toolbar-sep" />
        </>
      }
      viewControls={<DiagramMenu topo={virtual} options={options} onChange={onOptionsChange} onResetView={onResetView} />}
    >
      {(ref) =>
        virtual.groups.length ? (
          <TopoDiagramView
            ref={ref}
            topo={virtual}
            diagram={diagram}
            view={view ?? EMPTY_VIEW}
            onView={onViewChange}
            selection={selection}
            onSelect={onSelect}
          />
        ) : (
          <div className="empty-canvas">No device set groups to draw.</div>
        )
      }
    </CanvasFrame>
  );
});

interface TopoSplitShellProps {
  codeHidden: boolean;
  rail: ReactNode;
  codePane: ReactNode;
  diagramPane: ReactNode;
  bomPane: ReactNode;
}

/**
 * Isolates `Code width` and `BOM height` splitter geometry from sibling React subtrees:
 * pointer drag mutates `--topo-code-w` / `--topo-bom-h` CSS custom properties directly on `.topo-split`
 * (`0` React renders per pointermove frame), syncing React state once on pointer release or double-click reset.
 */
function TopoSplitShell({ codeHidden, rail, codePane, diagramPane, bomPane }: TopoSplitShellProps) {
  const [codeW, setCodeW] = useState(CODE_WIDTH_DEFAULT);
  const [bomH, setBomH] = useState(BOM_HEIGHT_DEFAULT);
  const codeWRef = useRef(CODE_WIDTH_DEFAULT);
  const bomHRef = useRef(BOM_HEIGHT_DEFAULT);
  const splitRef = useRef<HTMLDivElement>(null);

  const resizeCode = useCallback((px: number) => {
    const next = clampCodeWidth(px);
    codeWRef.current = next;
    splitRef.current?.style.setProperty('--topo-code-w', `${next}px`);
  }, []);

  const commitCode = useCallback(() => {
    setCodeW(codeWRef.current);
  }, []);

  const resetCode = useCallback(() => {
    codeWRef.current = CODE_WIDTH_DEFAULT;
    splitRef.current?.style.setProperty('--topo-code-w', `${CODE_WIDTH_DEFAULT}px`);
    setCodeW(CODE_WIDTH_DEFAULT);
  }, []);

  const resizeBom = useCallback((px: number) => {
    const next = clampBomHeight(px);
    bomHRef.current = next;
    splitRef.current?.style.setProperty('--topo-bom-h', `${next}px`);
  }, []);

  const commitBom = useCallback(() => {
    setBomH(bomHRef.current);
  }, []);

  const resetBom = useCallback(() => {
    bomHRef.current = BOM_HEIGHT_DEFAULT;
    splitRef.current?.style.setProperty('--topo-bom-h', `${BOM_HEIGHT_DEFAULT}px`);
    setBomH(BOM_HEIGHT_DEFAULT);
  }, []);

  const splitStyle = {
    '--topo-code-w': `${codeW}px`,
    '--topo-bom-h': `${bomH}px`,
  } as CSSProperties;

  return (
    <div ref={splitRef} className={`topo-split${codeHidden ? ' code-hidden' : ''}`} style={splitStyle}>
      {/* Hidden, the code pane stays mounted (scroll and caret kept) behind a rail. */}
      {codeHidden && rail}
      {codePane}
      {codeHidden ? (
        <span />
      ) : (
        <Splitter
          label="Code width"
          width={codeW}
          getLiveWidth={() => codeWRef.current}
          direction={1}
          onResize={resizeCode}
          onDragEnd={commitCode}
          onReset={resetCode}
        />
      )}
      <div className="topo-right">
        {diagramPane}
        <Splitter
          orientation="horizontal"
          label="BOM height"
          width={bomH}
          getLiveWidth={() => bomHRef.current}
          direction={-1}
          onResize={resizeBom}
          onDragEnd={commitBom}
          onReset={resetBom}
        />
        {bomPane}
      </div>
    </div>
  );
}

/**
 * Topo Builder: a topology file's source (left, can be hidden), the diagram of its virtual topology (right) and,
 * under it, the estimated BOM. A block or link clicked in the diagram is edited in the sidebar panel; "+ New" adds
 * them. Every edit rewrites the file's lines in place.
 */
export function TopoModule() {
  const topologies = useAppStore((s) => s.project.topologies);
  const rackDesigns = useAppStore((s) => s.project.rackDesigns);
  const layouts = useAppStore((s) => s.project.layouts);
  const selectedId = useAppStore((s) => s.selected.topo);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const update = useAppStore((s) => s.update);
  const remove = useAppStore((s) => s.remove);
  const lib = useLibrary();
  const codeHidden = usePreferences((s) => s.collapsed.topoCode);
  const togglePane = usePreferences((s) => s.togglePane);
  const [options, setOptions] = useState<DiagramOptions>(DEFAULT_OPTIONS);
  const [selection, setSelection] = useState<TopoSelection>();
  const [generateOpen, setGenerateOpen] = useState(false);
  const lastValidSourceByTopoRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    setSelection(undefined);
    setGenerateOpen(false);
  }, [selectedId]);
  const topo = topologies.find((t) => t.id === selectedId);
  useMemo(() => {
    if (topo && parseTopoLinkNames(topo.source) !== undefined) {
      lastValidSourceByTopoRef.current.set(topo.id, topo.source);
    }
  }, [topo]);
  // Parse off the typing path: the diagram follows the source a frame later on big files.
  const source = useDeferredValue(topo?.source ?? '');
  const virtual = useMemo(() => parseVirtual(source), [source]);
  // Device types, rack_design bindings, and port maps are checked against Devices, Optics & Cables, and Rack Designer.
  const hardware = useMemo(() => topoHardware(lib, virtual), [lib, virtual]);
  const problems = useMemo(
    () => [...virtual.problems, ...deviceIdProblems(virtual), ...hardwareProblems(lib, virtual, hardware, rackDesigns)],
    [virtual, lib, hardware, rackDesigns],
  );
  // The file as a map, for adding blocks and links (undefined while it does not parse).
  const doc = useMemo(() => {
    try {
      const d = parseYaml(topo?.source ?? '');
      return d === undefined || d === null ? {} : isObj(d) ? d : undefined;
    } catch {
      return undefined;
    }
  }, [topo?.source]);
  const yamlValid = Boolean(doc);
  const groups = doc && isObj(doc.device_set_groups) ? doc.device_set_groups : {};
  const view = topo?.view;
  // Each box names its device type as the Devices module does (an id it lacks: as written, flagged in the problems).
  const devices = useMemo(
    () =>
      Object.fromEntries(
        virtual.groups.filter((g) => g.deviceType).map((g) => [g.name, lib.devices.get(g.deviceType)?.name ?? g.deviceType!]),
      ),
    [virtual, lib],
  );
  const diagram = useMemo(() => layoutDiagram(virtual, options, view, devices), [virtual, options, view, devices]);

  const topoRef = useRef(topo);
  topoRef.current = topo;
  const docRef = useRef(doc);
  docRef.current = doc;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  /** A new file text; a renamed group carries its moved / collapsed state, split choice and selection along. */
  const setSource = useCallback(
    (next: string, renamed?: { from: string; to: string }, renamedLink?: { from: string; to: string }) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      update('topologies', curTopo.id, (t) => {
        const baselineSource =
          parseTopoLinkNames(t.source) !== undefined
            ? t.source
            : (lastValidSourceByTopoRef.current.get(t.id) ?? t.source);
        const nextItems = reconcileTopoBomItems(baselineSource, next, t.bom?.items, renamedLink);
        if (parseTopoLinkNames(next) !== undefined) {
          lastValidSourceByTopoRef.current.set(t.id, next);
        }
        const nextBom: TopoBomSettings | undefined = nextItems ? { ...t.bom, items: nextItems } : undefined;
        const { bom: _prevBom, ...rest } = t;
        return {
          ...rest,
          source: next,
          ...(renamed ? { view: renameInView(t.view, renamed.from, renamed.to) } : {}),
          ...(nextBom ? { bom: nextBom } : {}),
        };
      });
      if (!renamed) return;
      setSelection({ kind: 'group', name: renamed.to });
      setOptions((o) =>
        renamed.from in o.partition
          ? {
              ...o,
              partition: Object.fromEntries(
                Object.entries(o.partition).map(([k, v]) => [k === renamed.from ? renamed.to : k, v]),
              ),
            }
          : o,
      );
    },
    [update],
  );

  /** "+ New": a group (one device, one pool), or a link from the selected group (else the first) to another one. */
  const add = useCallback(
    (kind: 'group' | 'link') => {
      const curTopo = topoRef.current;
      const curDoc = docRef.current;
      if (!curTopo || !curDoc) return;
      if (kind === 'group') {
        const name = newGroupName(curTopo.source);
        setSource(addGroup(curTopo.source, name, { role: 'device', count: 1, ports: { p: 'p{1-4}' } }));
        setSelection({ kind: 'group', name });
        return;
      }
      const curGroups = isObj(curDoc.device_set_groups) ? curDoc.device_set_groups : {};
      const names = Object.keys(curGroups);
      const curSel = selectionRef.current;
      const from = curSel?.kind === 'group' && names.includes(curSel.name) ? curSel.name : names[0];
      const to = names.find((n) => n !== from) ?? from;
      const pool = (g: string) => {
        const x = curGroups[g];
        return (isObj(x) && isObj(x.ports) ? Object.keys(x.ports)[0] : undefined) ?? 'p';
      };
      const { source: next, index } = addLink(curTopo.source, {
        name: newLinkName(curTopo.source),
        from: { group: from, ports: pool(from) },
        to: { group: to, ports: pool(to) },
        pattern: { type: 'mesh', per_pair: 1 },
      });
      setSource(next);
      setSelection({ kind: 'link', index });
    },
    [setSource],
  );

  const handlePartitionRename = useCallback(
    (group: string, from: string, to: string) => setOptions((o) => renamePartitionInOptions(o, group, from, to)),
    [],
  );

  const handleEditorChange = useCallback((v: string) => setSource(v), [setSource]);
  const handleToggleCode = useCallback(() => togglePane('topoCode'), [togglePane]);

  const handleLinkCable = useCallback(
    (index: number, cableId: string | undefined) => {
      const curTopo = topoRef.current;
      if (curTopo && docRef.current) setSource(setLinkField(curTopo.source, index, ['cable'], cableId));
    },
    [setSource],
  );

  const handleBomChange = useCallback(
    (b: TopoBomSettings) => {
      const curTopo = topoRef.current;
      if (curTopo) update('topologies', curTopo.id, (t) => ({ ...t, bom: b.items ? b : undefined }));
    },
    [update],
  );

  const handleViewChange = useCallback(
    (vw: DiagramView) => {
      const curTopo = topoRef.current;
      if (curTopo) update('topologies', curTopo.id, (t) => ({ ...t, view: vw }));
    },
    [update],
  );

  const handleResetView = useCallback(() => {
    const curTopo = topoRef.current;
    if (curTopo) update('topologies', curTopo.id, (t) => ({ ...t, view: undefined }));
  }, [update]);

  const handleOpenGenerateLayout = useCallback(() => setGenerateOpen(true), []);

  const handleConfirmGenerateLayout = useCallback(
    (commit: GeneratedLayoutCommit) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      setGenerateOpen(false);
      applyGeneratedLayoutToStore(curTopo.id, commit);
    },
    [],
  );

  const liveVirtual = useMemo(() => (topo ? parseVirtual(topo.source) : virtual), [topo, virtual]);
  const generateDisabledReason =
    !yamlValid || liveVirtual.problems.length > 0
      ? 'Fix the YAML problems before generating a layout'
      : liveVirtual.groups.length === 0
        ? 'Add at least one device set group before generating a layout'
        : undefined;

  const create = () => {
    const t: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: uniqueId(slugify('topology'), topologies.map((x) => x.id)),
      name: 'New topology',
      source: SAMPLE_TOPOLOGY,
    };
    upsert('topologies', t);
    select('topo', t.id);
  };
  const duplicate = (id: string) => {
    const src = topologies.find((t) => t.id === id);
    if (!src) return;
    const copy = { ...src, id: uniqueId(`${src.id}-copy`, topologies.map((x) => x.id)), name: `${src.name} (copy)` };
    upsert('topologies', copy);
    select('topo', copy.id);
  };
  const problemsText = problems.length ? ` · ${problems.length} problem${problems.length > 1 ? 's' : ''}` : '';
  const hasViewOverrides = Boolean(view && (Object.keys(view.offsets ?? {}).length || view.collapsed?.length));
  const liveDcText = (
    key: 'id' | 'row_blocks' | 'rows_per_block' | 'tiles_per_row' | 'row_power_kw',
    fallback: string | number | undefined,
  ): string => {
    if (doc !== undefined) {
      const raw = isObj(doc.dc) ? doc.dc[key] : undefined;
      return raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw);
    }
    return fallback === undefined ? '' : String(fallback);
  };

  return (
    <>
    <ModuleLayout
      sidebar={
        <Sidebar
          title="Topologies"
          filterable
          selectedId={selectedId}
          items={topologies.map((t) => ({ id: t.id, name: t.name, path: [], keywords: t.source.slice(0, 400) }))}
          onSelect={(id) => select('topo', id)}
          onNew={create}
          onDuplicate={duplicate}
          onDelete={(id) => {
            if (confirm('Delete this topology?')) {
              remove('topologies', id);
              select('topo', undefined);
            }
          }}
          emptyText="Create a topology."
          header={
            topo && (
              <div className="pad topo-name">
                <input
                  aria-label="Topology name"
                  title="Topology name"
                  value={topo.name}
                  onChange={(e) => update('topologies', topo.id, (t) => ({ ...t, name: e.target.value }))}
                />
                <Draft
                  label="DC id"
                  title={yamlValid ? 'DC id (dc.id in YAML)' : 'Fix the YAML problems first'}
                  placeholder={virtual.name || topo.name}
                  value={liveDcText('id', virtual.dc?.id)}
                  disabled={!yamlValid}
                  onCommit={(v) => {
                    if (yamlValid) setSource(setDcId(topo.source, v));
                  }}
                />
                <div className="topo-dc-grid">
                  <Field label="Row blocks">
                    <Draft
                      label="Row blocks"
                      title={yamlValid ? 'Row blocks (dc.row_blocks in YAML)' : 'Fix the YAML problems first'}
                      placeholder="—"
                      value={liveDcText('row_blocks', virtual.dc?.rowBlocks)}
                      disabled={!yamlValid}
                      accept={acceptOptionalPositiveInt}
                      onCommit={(v) => {
                        if (yamlValid) setSource(setDcField(topo.source, 'row_blocks', parseOptionalPositiveInt(v)));
                      }}
                    />
                  </Field>
                  <Field label="Rows / block">
                    <Draft
                      label="Rows / block"
                      title={yamlValid ? 'Rows per block (dc.rows_per_block in YAML)' : 'Fix the YAML problems first'}
                      placeholder="—"
                      value={liveDcText('rows_per_block', virtual.dc?.rowsPerBlock)}
                      disabled={!yamlValid}
                      accept={acceptOptionalPositiveInt}
                      onCommit={(v) => {
                        if (yamlValid) setSource(setDcField(topo.source, 'rows_per_block', parseOptionalPositiveInt(v)));
                      }}
                    />
                  </Field>
                  <Field label="Tiles / row">
                    <Draft
                      label="Tiles / row"
                      title={yamlValid ? 'Tiles per row (dc.tiles_per_row in YAML)' : 'Fix the YAML problems first'}
                      placeholder="—"
                      value={liveDcText('tiles_per_row', virtual.dc?.tilesPerRow)}
                      disabled={!yamlValid}
                      accept={acceptOptionalPositiveInt}
                      onCommit={(v) => {
                        if (yamlValid) setSource(setDcField(topo.source, 'tiles_per_row', parseOptionalPositiveInt(v)));
                      }}
                    />
                  </Field>
                  <Field label="Row power (kW)">
                    <Draft
                      label="Row power (kW)"
                      title={yamlValid ? 'Row power budget in kW (dc.row_power_kw in YAML)' : 'Fix the YAML problems first'}
                      placeholder="—"
                      value={liveDcText('row_power_kw', virtual.dc?.rowPowerKw)}
                      disabled={!yamlValid}
                      accept={acceptOptionalPositiveNumber}
                      onCommit={(v) => {
                        if (yamlValid) setSource(setDcField(topo.source, 'row_power_kw', parseOptionalPositiveNumber(v)));
                      }}
                    />
                  </Field>
                </div>
              </div>
            )
          }
          lower={
            topo && (
              <TopoInspector
                lib={lib}
                rackDesigns={rackDesigns}
                source={topo.source}
                virtual={virtual}
                hardware={hardware}
                selection={selection}
                onSelect={setSelection}
                onSource={setSource}
                onPartitionRename={handlePartitionRename}
              />
            )
          }
        />
      }
      canvas={
        topo ? (
          <TopoSplitShell
            codeHidden={codeHidden}
            rail={
              <button
                type="button"
                className={`pane-rail pane-rail-left ${problems.length ? 'bad' : ''}`}
                title="Show the code"
                aria-label="Show the code"
                onClick={handleToggleCode}
              >
                <b>»</b>
                <span>{`Code${problemsText}`}</span>
              </button>
            }
            codePane={
              <TopoCodePane
                codeHidden={codeHidden}
                source={topo.source}
                problems={problems}
                onChange={handleEditorChange}
                onHide={handleToggleCode}
              />
            }
            diagramPane={
              <TopoDiagramPane
                topoId={topo.id}
                topoName={topo.name}
                virtual={virtual}
                diagram={diagram}
                options={options}
                view={view}
                selection={selection}
                canLink={Object.keys(groups).length > 0}
                yamlValid={yamlValid}
                generateDisabledReason={generateDisabledReason}
                onAdd={add}
                onGenerateLayout={handleOpenGenerateLayout}
                onOptionsChange={setOptions}
                onResetView={hasViewOverrides ? handleResetView : undefined}
                onViewChange={handleViewChange}
                onSelect={setSelection}
              />
            }
            bomPane={
              <TopoBomPane
                lib={lib}
                topo={virtual}
                hardware={hardware}
                yamlValid={yamlValid}
                onLinkCable={handleLinkCable}
                settings={topo.bom ?? NO_BOM}
                filename={topo.id}
                onChange={handleBomChange}
              />
            }
          />
        ) : (
          <EmptyCanvas text="Select or create a topology." />
        )
      }
    />
    {topo && generateOpen && !generateDisabledReason && (
      <GenerateLayoutDialog
        topo={topo}
        virtual={liveVirtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={layouts}
        onCancel={() => setGenerateOpen(false)}
        onConfirm={handleConfirmGenerateLayout}
      />
    )}
    </>
  );
}
