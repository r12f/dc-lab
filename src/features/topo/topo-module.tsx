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
  diagramViewsEqual,
  groupNamesFromYamlValue,
  layoutDiagram,
  normalizeTopology,
  parseTopoGroupNames,
  pruneDiagramView,
  prunePartitionOverrides,
  reconcileDiagramView,
  reconcilePartitionOverrides,
  renamePartitionInOptions,
  type DiagramOptions,
  type DiagramView,
} from '../../domain/topo/diagram';
import {
  parseTopoLinkNames,
  reconcileTopoBomItems,
  type TopoBomSettings,
  type TopoLinkEditHint,
} from '../../domain/topo/bom';
import { hardwareProblems, topoHardware } from '../../domain/topo/hardware';
import { deviceIdProblems } from '../../domain/topo/devices';
import { addGroup, addLink, newGroupName, newLinkName, setLinkField } from '../../domain/topo/edit';
import { parseYaml, type YamlValue } from '../../domain/topo/yaml';
import { Button } from '../../ui/button';
import { useTraces } from '../../state/traces';
import { DiagramMenu } from './diagram-menu';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { TopoEditor } from './topo-editor';
import { TopoDiagramView } from './topo-diagram';
import { TopoBomPane } from './topo-bom';
import { TopoInspector, type TopoSelection } from './topo-inspector';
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
const EMPTY_PARTITION: Record<string, string> = {};

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function partitionMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
  }
  return true;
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
  store.commitGeneratedLayout(commit.layout, topoId, commit.nextSource);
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
  const projectEpoch = useAppStore((s) => s.projectEpoch);
  const selectedId = useAppStore((s) => s.selected.topo);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const update = useAppStore((s) => s.update);
  const remove = useAppStore((s) => s.remove);
  const lib = useLibrary();
  const codeHidden = usePreferences((s) => s.collapsed.topoCode);
  const togglePane = usePreferences((s) => s.togglePane);
  const [ports, setPorts] = useState(DEFAULT_OPTIONS.ports);
  const [partitionByTopo, setPartitionByTopo] = useState<Record<string, Record<string, string>>>({});
  const [selection, setSelection] = useState<TopoSelection>();
  const [generateOpen, setGenerateOpen] = useState(false);
  const lastValidSourceByTopoRef = useRef<
    Map<string, { lastValid?: string; lastValidGroups?: string; lastSeen: string }>
  >(new Map());
  const renamedTopoIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (renamedTopoIdRef.current !== undefined && renamedTopoIdRef.current === selectedId) {
      renamedTopoIdRef.current = undefined;
      return;
    }
    renamedTopoIdRef.current = undefined;
    setSelection(undefined);
    setGenerateOpen(false);
  }, [selectedId]);
  const topo = topologies.find((t) => t.id === selectedId);
  const rawSource = topo?.source;
  // Parse off the typing path: the diagram follows the source a frame later on big files.
  const source = useDeferredValue(rawSource ?? '');
  const virtual = useMemo(() => parseVirtual(source), [source]);
  // Device types, rack_design bindings, and port maps are checked against Devices, Optics & Cables, and Rack Designer.
  const hardware = useMemo(() => topoHardware(lib, virtual), [lib, virtual]);
  const problems = useMemo(
    () => [...virtual.problems, ...deviceIdProblems(virtual), ...hardwareProblems(lib, virtual, hardware, rackDesigns)],
    [virtual, lib, hardware, rackDesigns],
  );
  // The file as a map, for adding blocks and links (undefined while it does not parse).
  const parsedDoc = useMemo(() => {
    if (rawSource === undefined) return { doc: undefined, groupNames: undefined };
    try {
      const d = parseYaml(rawSource);
      const docObj = d === undefined || d === null ? {} : isObj(d) ? d : undefined;
      return {
        doc: docObj,
        groupNames: groupNamesFromYamlValue(d, false),
      };
    } catch {
      return { doc: undefined, groupNames: undefined };
    }
  }, [rawSource]);
  const { doc, groupNames: docGroupNames } = parsedDoc;
  const docGroupSet = useMemo(() => (docGroupNames ? new Set(docGroupNames) : undefined), [docGroupNames]);
  useEffect(() => {
    const liveKeys = new Set(topologies.map((t) => `${projectEpoch}:${t.id}`));
    for (const k of lastValidSourceByTopoRef.current.keys()) {
      if (!liveKeys.has(k)) lastValidSourceByTopoRef.current.delete(k);
    }
    if (topo) {
      const topoKey = `${projectEpoch}:${topo.id}`;
      const prev = lastValidSourceByTopoRef.current.get(topoKey);
      if (!prev || prev.lastSeen !== topo.source) {
        const prevHadGroups = prev?.lastValidGroups !== undefined;
        const groupsValid =
          topo.source === rawSource && docGroupNames !== undefined
            ? true
            : parseTopoGroupNames(topo.source, prevHadGroups) !== undefined;
        lastValidSourceByTopoRef.current.set(topoKey, {
          lastValid: parseTopoLinkNames(topo.source) !== undefined ? topo.source : prev?.lastValid,
          lastValidGroups: groupsValid ? topo.source : prev?.lastValidGroups,
          lastSeen: topo.source,
        });
      }
    }
    setPartitionByTopo((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const liveByKey = new Map(topologies.map((t) => [`${projectEpoch}:${t.id}`, t]));
      let changed = false;
      const next: Record<string, Record<string, string>> = {};
      for (const [k, map] of Object.entries(prev)) {
        const t = liveByKey.get(k);
        if (!t) {
          changed = true;
          continue;
        }
        const tracked = lastValidSourceByTopoRef.current.get(k);
        const pruned = reconcilePartitionOverrides(map, t.source, undefined, tracked?.lastValidGroups);
        if (Object.keys(pruned).length === 0) {
          changed = true;
          continue;
        }
        if (pruned !== map) changed = true;
        next[k] = pruned;
      }
      return changed ? next : prev;
    });
  }, [topologies, topo, projectEpoch, rawSource, docGroupNames]);
  const yamlValid = Boolean(doc);
  const groups = doc && isObj(doc.device_set_groups) ? doc.device_set_groups : {};
  const topoSessionKey = topo ? `${projectEpoch}:${topo.id}` : undefined;
  const rawPartition =
    topoSessionKey && Object.hasOwn(partitionByTopo, topoSessionKey)
      ? partitionByTopo[topoSessionKey]
      : EMPTY_PARTITION;
  const activePartition = useMemo(
    () => prunePartitionOverrides(rawPartition, docGroupSet),
    [rawPartition, docGroupSet],
  );
  const options = useMemo<DiagramOptions>(
    () => ({ ports, partition: activePartition }),
    [ports, activePartition],
  );
  const view = useMemo(() => pruneDiagramView(topo?.view, docGroupSet), [topo?.view, docGroupSet]);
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
  const docGroupSetRef = useRef(docGroupSet);
  docGroupSetRef.current = docGroupSet;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  /** A new file text; a renamed group carries its moved / collapsed state, split choice and selection along, while deleted groups are pruned. */
  const setSource = useCallback(
    (next: string, renamed?: { from: string; to: string }, linkEdit?: TopoLinkEditHint) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      const topoKey = `${useAppStore.getState().projectEpoch}:${curTopo.id}`;
      let groupBaselineForOptions = curTopo.source;
      update('topologies', curTopo.id, (t) => {
        const tracked = lastValidSourceByTopoRef.current.get(topoKey);
        const baselineSource =
          parseTopoLinkNames(t.source) !== undefined
            ? t.source
            : (tracked && tracked.lastSeen === t.source && tracked.lastValid !== undefined ? tracked.lastValid : t.source);
        const groupBaselineSource =
          parseTopoGroupNames(t.source) !== undefined
            ? t.source
            : (tracked && tracked.lastSeen === t.source && tracked.lastValidGroups !== undefined
                ? tracked.lastValidGroups
                : t.source);
        groupBaselineForOptions = groupBaselineSource;
        const nextItems = reconcileTopoBomItems(baselineSource, next, t.bom?.items, linkEdit);
        const nextView = reconcileDiagramView(t.view, next, renamed, groupBaselineSource);
        const nextValid = parseTopoLinkNames(next) !== undefined;
        const prevHadGroups = parseTopoGroupNames(groupBaselineSource) !== undefined;
        const nextGroupsValid = parseTopoGroupNames(next, prevHadGroups) !== undefined;
        lastValidSourceByTopoRef.current.set(topoKey, {
          lastValid: nextValid ? next : (parseTopoLinkNames(baselineSource) !== undefined ? baselineSource : undefined),
          lastValidGroups: nextGroupsValid ? next : (prevHadGroups ? groupBaselineSource : undefined),
          lastSeen: next,
        });
        const nextBom: TopoBomSettings | undefined = nextItems
          ? (t.bom && nextItems === t.bom.items ? t.bom : { ...t.bom, items: nextItems })
          : undefined;
        const viewUnchanged =
          nextView === undefined ? !Object.hasOwn(t, 'view') : diagramViewsEqual(t.view, nextView);
        const bomUnchanged =
          nextBom === undefined ? !Object.hasOwn(t, 'bom') : nextBom === t.bom;
        if (next === t.source && viewUnchanged && bomUnchanged) {
          return t;
        }
        const { bom: _prevBom, view: _prevView, ...rest } = t;
        void _prevBom;
        void _prevView;
        const resolvedView = viewUnchanged ? t.view : nextView;
        return {
          ...rest,
          source: next,
          ...(resolvedView ? { view: resolvedView } : {}),
          ...(nextBom ? { bom: nextBom } : {}),
        };
      });
      setPartitionByTopo((prev) => {
        const cur = Object.hasOwn(prev, topoKey) ? prev[topoKey] : undefined;
        if (!cur) return prev;
        const reconciled = reconcilePartitionOverrides(cur, next, renamed, groupBaselineForOptions);
        if (reconciled === cur) return prev;
        if (Object.keys(reconciled).length === 0) {
          const rest = { ...prev };
          delete rest[topoKey];
          return rest;
        }
        return { ...prev, [topoKey]: reconciled };
      });
      if (renamed) {
        setSelection({ kind: 'group', name: renamed.to });
      }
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
      setSource(next, undefined, { kind: 'insert', indices: [index] });
      setSelection({ kind: 'link', index });
    },
    [setSource],
  );

  const handleOptionsChange = useCallback((next: DiagramOptions) => {
    setPorts(next.ports);
    const curTopo = topoRef.current;
    if (!curTopo) return;
    const key = `${useAppStore.getState().projectEpoch}:${curTopo.id}`;
    const cleaned = prunePartitionOverrides(next.partition, docGroupSetRef.current);
    setPartitionByTopo((prev) => {
      const cur = Object.hasOwn(prev, key) ? prev[key] : EMPTY_PARTITION;
      if (partitionMapsEqual(cur, cleaned)) return prev;
      if (Object.keys(cleaned).length === 0) {
        if (!Object.hasOwn(prev, key)) return prev;
        const rest = { ...prev };
        delete rest[key];
        return rest;
      }
      return { ...prev, [key]: cleaned };
    });
  }, []);

  const handlePartitionRename = useCallback(
    (group: string, from: string, to: string) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      const key = `${useAppStore.getState().projectEpoch}:${curTopo.id}`;
      setPartitionByTopo((prev) => {
        const cur = Object.hasOwn(prev, key) ? prev[key] : undefined;
        if (!cur) return prev;
        const nextOpts = renamePartitionInOptions({ ports: true, partition: cur }, group, from, to);
        if (nextOpts.partition === cur) return prev;
        return { ...prev, [key]: nextOpts.partition };
      });
    },
    [],
  );

  const handleRenameTopoId = useCallback((oldId: string, newId: string) => {
    renamedTopoIdRef.current = newId;
    const epoch = useAppStore.getState().projectEpoch;
    const oldKey = `${epoch}:${oldId}`;
    const newKey = `${epoch}:${newId}`;
    const tracked = lastValidSourceByTopoRef.current.get(oldKey);
    if (tracked) {
      lastValidSourceByTopoRef.current.delete(oldKey);
      lastValidSourceByTopoRef.current.set(newKey, tracked);
    }
    setPartitionByTopo((prev) => {
      if (!Object.hasOwn(prev, oldKey)) return prev;
      const { [oldKey]: map, ...rest } = prev;
      return { ...rest, [newKey]: map };
    });
  }, []);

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
      if (!curTopo) return;
      update('topologies', curTopo.id, (t) => {
        const nextBom = b.items && Object.keys(b.items).length > 0 ? b : undefined;
        if (nextBom === undefined && !Object.hasOwn(t, 'bom')) return t;
        if (nextBom === t.bom) return t;
        const { bom: _prevBom, ...rest } = t;
        void _prevBom;
        return nextBom ? { ...rest, bom: nextBom } : rest;
      });
    },
    [update],
  );

  const handleViewChange = useCallback(
    (vw: DiagramView) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      update('topologies', curTopo.id, (t) => {
        const nextView = reconcileDiagramView(vw, t.source);
        const viewUnchanged =
          nextView === undefined ? !Object.hasOwn(t, 'view') : diagramViewsEqual(t.view, nextView);
        if (viewUnchanged) return t;
        const { view: _prevView, ...rest } = t;
        void _prevView;
        return nextView ? { ...rest, view: nextView } : rest;
      });
    },
    [update],
  );

  const handleResetView = useCallback(() => {
    const curTopo = topoRef.current;
    if (!curTopo) return;
    update('topologies', curTopo.id, (t) => {
      if (!Object.hasOwn(t, 'view')) return t;
      const { view: _prevView, ...rest } = t;
      void _prevView;
      return rest;
    });
  }, [update]);

  const handleOpenGenerateLayout = useCallback(() => setGenerateOpen(true), []);
  const handleCancelGenerateLayout = useCallback(() => setGenerateOpen(false), []);

  const handleConfirmGenerateLayout = useCallback(
    (commit: GeneratedLayoutCommit) => {
      const curTopo = topoRef.current;
      if (!curTopo) return;
      setGenerateOpen(false);
      applyGeneratedLayoutToStore(curTopo.id, commit);
    },
    [],
  );

  const topoSource = topo?.source;
  const liveVirtual = useMemo(
    () => (topoSource !== undefined && topoSource !== source ? parseVirtual(topoSource) : virtual),
    [topoSource, source, virtual],
  );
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
    const copy = normalizeTopology({
      ...structuredClone(src),
      id: uniqueId(`${src.id}-copy`, topologies.map((x) => x.id)),
      name: `${src.name} (copy)`,
    });
    const srcKey = `${projectEpoch}:${src.id}`;
    const copyKey = `${projectEpoch}:${copy.id}`;
    setPartitionByTopo((prev) =>
      Object.hasOwn(prev, srcKey) ? { ...prev, [copyKey]: { ...prev[srcKey] } } : prev,
    );
    upsert('topologies', copy);
    select('topo', copy.id);
  };
  const problemsText = problems.length ? ` · ${problems.length} problem${problems.length > 1 ? 's' : ''}` : '';
  const hasViewOverrides = Boolean(view);

  return (
    <>
    <ModuleLayout
      sidebar={
        <Sidebar
          title="Topologies"
          filterable
          selectedId={selectedId}
          items={topologies.map((t) => ({ id: t.id, name: t.name.trim() || t.id, path: [], keywords: t.source.slice(0, 400) }))}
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
                  onChange={(e) =>
                    update('topologies', topo.id, (t) => (t.name === e.target.value ? t : { ...t, name: e.target.value }))
                  }
                />
              </div>
            )
          }
          lower={
            topo && (
              <TopoInspector
                lib={lib}
                rackDesigns={rackDesigns}
                topoId={topo.id}
                topoName={topo.name}
                source={topo.source}
                virtual={virtual}
                hardware={hardware}
                selection={selection}
                onSelect={setSelection}
                onSource={setSource}
                onPartitionRename={handlePartitionRename}
                onRenameId={handleRenameTopoId}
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
                topoName={topo.name.trim() || topo.id}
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
                onOptionsChange={handleOptionsChange}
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
        onCancel={handleCancelGenerateLayout}
        onConfirm={handleConfirmGenerateLayout}
      />
    )}
    </>
  );
}
