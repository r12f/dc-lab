import { useCallback, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../state/store';
import { useLibrary } from '../../state/use-library';
import { useDesignLookup } from '../../state/use-designs';
import { newLayout } from '../../domain/layout/factory';
import { findColo } from '../../domain/layout/types';
import { slugify, uniqueId } from '../../domain/ids';
import { ModuleLayout } from '../../ui/module-layout';
import { Sidebar, type SidebarItem } from '../../ui/sidebar';
import { CanvasFrame, EmptyCanvas } from '../../ui/canvas-frame';
import { DcCanvas } from './dc-canvas';
import { coloDrawingWidthPx, LayoutCanvas } from './layout-canvas';
import { LOD_ZOOM_THRESHOLD } from './row-drawing';
import { DcInspector, LayoutInspector } from './layout-inspector';
import { LayoutToolbar, LayoutViewControls } from './layout-toolbar';
import { useLayoutShortcuts } from './use-layout-shortcuts';
import { useLayoutEditor } from './use-layout-editor';
import { useLayoutDerived } from './use-layout-derived';
import type { LayoutSelection } from './selection';
import { CrossCablingPanel, type CrossSides } from './cross-cabling-panel';
import { CheckMenu } from '../../ui/check-menu';
import { LAYOUT_VIEW_ITEMS, type LayoutViewItem } from './layout-view';
import { RackPalette } from './rack-palette';
import { assignmentAt } from '../../domain/layout/tiles';
import { reconcileLayoutTraces } from '../../domain/layout/topo-trace';
import type { TileRef } from '../../domain/layout/assign';
import { TraceList, TracePanel, type TraceSides } from './trace-panel';
import { TraceView } from './trace-view';
import { useTraces } from '../../state/traces';
import { Segmented } from '../../ui/segmented';
import { Button } from '../../ui/button';

const COLO_ITEM_PREFIX = 'colo\u0000';
const EMPTY_COLO_IDS: readonly string[] = [];

export function encodeColoSidebarId(layoutId: string, coloId: string): string {
  return `${COLO_ITEM_PREFIX}${layoutId}\u0000${coloId}`;
}

export function parseColoSidebarId(id: string): { layoutId: string; coloId: string } | undefined {
  if (!id.startsWith(COLO_ITEM_PREFIX)) return undefined;
  const rest = id.slice(COLO_ITEM_PREFIX.length);
  const sep = rest.indexOf('\u0000');
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  return { layoutId: rest.slice(0, sep), coloId: rest.slice(sep + 1) };
}

export function LayoutModule() {
  const lib = useLibrary();
  const designs = useDesignLookup();
  const layouts = useAppStore((s) => s.project.layouts);
  const projectEpoch = useAppStore((s) => s.projectEpoch);
  const layoutEpochs = useAppStore((s) => s.layoutEpochs);
  const selectedId = useAppStore((s) => s.selected.layout);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const remove = useAppStore((s) => s.remove);
  /** Canvas mode: the plan, cross-rack cabling, or topo tracing. */
  const [mode, setMode] = useState<'plan' | 'cabling' | 'tracing'>('plan');
  const cabling = mode === 'cabling';
  const tracing = mode === 'tracing';
  const traceId = useTraces((s) => s.openId);
  const openTrace = useTraces((s) => s.open);
  const allTraces = useTraces((s) => s.traces);
  const traceOffsets = useTraces((s) => s.offsets);
  const resetOffsets = useTraces((s) => s.resetOffsets);
  const hidePass = useTraces((s) => s.hidePass);
  const setHidePass = useTraces((s) => s.setHidePass);
  const [hiddenView, setHiddenView] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<string>();
  const [coloByLayout, setColoByLayout] = useState<Record<string, string>>({});
  const [coloSubSelected, setColoSubSelected] = useState(false);
  const rackDesigns = useAppStore((s) => s.project.rackDesigns);

  const coloSessionKey = useCallback(
    (layoutId: string) => `${projectEpoch}:${layoutId}:${Object.hasOwn(layoutEpochs, layoutId) ? layoutEpochs[layoutId] : 0}`,
    [projectEpoch, layoutEpochs],
  );
  const layout = layouts.find((l) => l.id === selectedId);
  const derived = useLayoutDerived(lib, designs, layout);
  const layoutSessionKey = layout ? coloSessionKey(layout.id) : `${projectEpoch}:`;
  const rememberedColoId = layout && Object.hasOwn(coloByLayout, layoutSessionKey) ? coloByLayout[layoutSessionKey] : undefined;
  const activeColo = layout ? findColo(layout, rememberedColoId) : undefined;
  if (!activeColo && coloSubSelected) setColoSubSelected(false);
  const dcOverview = Boolean(layout && (!activeColo || (mode === 'plan' && !coloSubSelected)));

  const [scoped, setScoped] = useState<{
    key: string;
    coloIds: string[];
    sel?: LayoutSelection;
    traceSides: TraceSides;
    sides: CrossSides;
  }>({ key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} });
  const active = scoped.key === layoutSessionKey
    ? scoped
    : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} };

  const layoutColos = layout?.colos;
  const validColoIds = useMemo(
    () => (layoutColos ? new Set(layoutColos.map((c) => c.id)) : undefined),
    [layoutColos],
  );
  const selectedColoIds = useMemo(() => {
    if (!validColoIds || !active.coloIds.length) return EMPTY_COLO_IDS;
    const filtered = active.coloIds.filter((id) => validColoIds.has(id));
    return filtered.length ? filtered : EMPTY_COLO_IDS;
  }, [active.coloIds, validColoIds]);

  const activeColoRowById = useMemo(
    () =>
      activeColo
        ? (derived?.colosById.get(activeColo.id)?.rowMapById ?? new Map(activeColo.rows.map((r) => [r.id, r])))
        : undefined,
    [activeColo, derived],
  );

  const sidebarItems = useMemo(
    () =>
      layouts.map((l): SidebarItem => {
        const isActiveDerived = derived && l === layout;
        const coloRackCounts = new Map<string, number>();
        if (isActiveDerived) {
          for (const cm of derived.metrics.colos) coloRackCounts.set(cm.coloId, cm.rackCount);
        } else {
          const countByRow = new Map<string, number>();
          for (const a of l.assignments) countByRow.set(a.rowId, (countByRow.get(a.rowId) ?? 0) + 1);
          for (const c of l.colos) {
            coloRackCounts.set(
              c.id,
              c.rows.reduce((n, r) => n + (countByRow.get(r.id) ?? 0), 0),
            );
          }
        }

        let labelsCache:
          | {
              labelsByRow: Map<string, string[]>;
              orphanKeywords: string | undefined;
            }
          | undefined;
        const ensureLabels = () => {
          if (!labelsCache) {
            const ownedRowIds = new Set<string>();
            for (const c of l.colos) {
              for (const r of c.rows) ownedRowIds.add(r.id);
            }
            const labelsByRow = new Map<string, string[]>();
            const orphanLabels: string[] = [];
            for (const a of l.assignments) {
              if (!ownedRowIds.has(a.rowId)) {
                orphanLabels.push(a.label);
                continue;
              }
              let list = labelsByRow.get(a.rowId);
              if (!list) {
                list = [];
                labelsByRow.set(a.rowId, list);
              }
              list.push(a.label);
            }
            labelsCache = {
              labelsByRow,
              orphanKeywords: orphanLabels.length ? orphanLabels.join(' ') : undefined,
            };
          }
          return labelsCache;
        };

        const item: SidebarItem = {
          id: l.id,
          name: l.name.trim() || l.id,
          path: [],
          badge: `${l.assignments.length} racks`,
          children: l.colos.map((c) => {
            let cachedColoKeywords: string | undefined;
            const child: SidebarItem = {
              id: encodeColoSidebarId(l.id, c.id),
              matchId: '',
              name: c.name.trim() || c.id,
              path: [],
              badge: `${coloRackCounts.get(c.id) ?? 0} racks`,
            };
            Object.defineProperty(child, 'keywords', {
              enumerable: true,
              get() {
                if (cachedColoKeywords === undefined) {
                  const { labelsByRow } = ensureLabels();
                  const coloKeywords: string[] = [];
                  for (const r of c.rows) {
                    coloKeywords.push(r.name);
                    const rowLabels = labelsByRow.get(r.id);
                    if (rowLabels) {
                      for (const lbl of rowLabels) coloKeywords.push(lbl);
                    }
                  }
                  cachedColoKeywords = coloKeywords.join(' ');
                }
                return cachedColoKeywords;
              },
            });
            return child;
          }),
        };
        Object.defineProperty(item, 'keywords', {
          enumerable: true,
          get() {
            return ensureLabels().orphanKeywords;
          },
        });
        return item;
      }),
    [layouts, layout, derived],
  );

  const activePicked = picked && rackDesigns.some((d) => d.id === picked) ? picked : undefined;
  const layoutTraces = useMemo(
    () => (layout ? reconcileLayoutTraces(lib, designs, layout, allTraces) : []),
    [lib, designs, layout, allTraces],
  );
  const shownTrace = tracing ? layoutTraces.find((t) => t.id === traceId) : undefined;

  const sel = useMemo((): LayoutSelection | undefined => {
    const raw = active.sel;
    if (!layout || !activeColo || dcOverview || shownTrace || !raw) return undefined;
    if (raw.kind === 'assignment') {
      const ids = raw.ids.filter((id) => {
        const a = derived?.index.byId.get(id);
        return !!a && Boolean(activeColoRowById?.has(a.rowId));
      });
      if (!ids.length) return undefined;
      return ids.length === raw.ids.length ? raw : { kind: 'assignment', ids };
    }
    if (raw.kind === 'tile') {
      const tiles = raw.tiles.filter((t) => {
        const r = activeColoRowById?.get(t.rowId);
        return !!r && t.tile >= 0 && t.tile < r.tileCount;
      });
      if (!tiles.length) return undefined;
      return tiles.length === raw.tiles.length ? raw : { kind: 'tile', tiles };
    }
    const validIds = new Set(
      (raw.kind === 'row'
        ? activeColo.rows
        : raw.kind === 'aisle'
          ? activeColo.aisles
          : raw.kind === 'tray'
            ? activeColo.trays
            : raw.kind === 'facility'
              ? activeColo.facilities
              : activeColo.doors
      ).map((x) => x.id),
    );
    const ids = raw.ids.filter((id) => validIds.has(id));
    if (!ids.length) return undefined;
    return ids.length === raw.ids.length ? raw : { kind: raw.kind, ids };
  }, [active.sel, layout, activeColo, dcOverview, shownTrace, derived, activeColoRowById]);

  const validAssignmentById = derived?.index.byId;
  const traceSides: TraceSides = {
    a: active.traceSides.a && validAssignmentById?.has(active.traceSides.a.assignmentId) ? active.traceSides.a : undefined,
    b: active.traceSides.b && validAssignmentById?.has(active.traceSides.b.assignmentId) ? active.traceSides.b : undefined,
  };
  const sides: CrossSides = {
    a: active.sides.a && validAssignmentById?.has(active.sides.a) ? active.sides.a : undefined,
    b: active.sides.b && validAssignmentById?.has(active.sides.b) ? active.sides.b : undefined,
  };
  const setSel = useCallback(
    (next: LayoutSelection | undefined) =>
      setScoped((cur) => ({
        ...(cur.key === layoutSessionKey ? cur : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} }),
        sel: next,
      })),
    [layoutSessionKey],
  );
  const setSelectedColoIds = useCallback(
    (coloIds: string[]) => {
      setScoped((cur) => ({
        ...(cur.key === layoutSessionKey ? cur : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} }),
        coloIds,
      }));
      if (mode !== 'plan' && coloIds.length === 1 && layout) {
        setColoByLayout((prev) => ({ ...prev, [layoutSessionKey]: coloIds[0]! }));
        setColoSubSelected(true);
      }
    },
    [layout, layoutSessionKey, mode],
  );
  const setTraceSides = useCallback(
    (next: TraceSides) =>
      setScoped((cur) => ({
        ...(cur.key === layoutSessionKey ? cur : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} }),
        traceSides: next,
      })),
    [layoutSessionKey],
  );
  const setSides = useCallback(
    (next: CrossSides) =>
      setScoped((cur) => ({
        ...(cur.key === layoutSessionKey ? cur : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} }),
        sides: next,
      })),
    [layoutSessionKey],
  );

  const openColoFloorPlan = useCallback(
    (coloId: string) => {
      if (!layout) return;
      setColoByLayout((prev) => ({ ...prev, [layoutSessionKey]: coloId }));
      setColoSubSelected(true);
      setScoped((cur) => ({
        ...(cur.key === layoutSessionKey ? cur : { key: layoutSessionKey, coloIds: [], traceSides: {}, sides: {} }),
        coloIds: [coloId],
        sel: undefined,
      }));
      openTrace(undefined);
    },
    [layout, layoutSessionKey, openTrace],
  );

  const handleRenameLayoutId = useCallback(
    (oldId: string, newId: string) => {
      const st = useAppStore.getState();
      const oldKey = `${projectEpoch}:${oldId}:${Object.hasOwn(layoutEpochs, oldId) ? layoutEpochs[oldId] : 0}`;
      const newKey = `${st.projectEpoch}:${newId}:${Object.hasOwn(st.layoutEpochs, newId) ? st.layoutEpochs[newId] : 0}`;
      setColoByLayout((prev) => {
        if (!Object.hasOwn(prev, oldKey)) return prev;
        const { [oldKey]: remembered, ...rest } = prev;
        return { ...rest, [newKey]: remembered };
      });
      setScoped((cur) => (cur.key === oldKey ? { ...cur, key: newKey } : cur));
    },
    [projectEpoch, layoutEpochs],
  );

  const crossSides = useMemo(
    () => (cabling ? [sides.a, sides.b] : tracing ? [traceSides.a?.assignmentId, traceSides.b?.assignmentId] : undefined),
    [cabling, tracing, sides.a, sides.b, traceSides.a?.assignmentId, traceSides.b?.assignmentId],
  );
  const dcOverviewMetrics = dcOverview ? derived?.metrics : undefined;
  const editor = useLayoutEditor(lib, designs, layout, activeColo?.id);
  const dcShortcutTarget = useMemo(
    () => (dcOverview && !shownTrace ? { ids: selectedColoIds, onSelect: setSelectedColoIds } : undefined),
    [dcOverview, shownTrace, selectedColoIds, setSelectedColoIds],
  );
  useLayoutShortcuts(editor, sel, setSel, Boolean(layout && !shownTrace), dcShortcutTarget, Boolean(shownTrace));

  const create = () => {
    const l = newLayout(uniqueId(slugify('dc layout'), layouts.map((x) => x.id)), 'New DC layout');
    upsert('layouts', l);
    setColoSubSelected(false);
    setMode('plan');
    select('layout', l.id);
    openTrace(undefined);
  };
  const selTiles: TileRef[] = sel?.kind === 'tile' ? sel.tiles : [];
  const freeTiles =
    layout && !dcOverview
      ? selTiles.filter(
          (t) => !assignmentAt(lib, designs, layout, t.rowId, t.tile, derived?.index.byRow.get(t.rowId)),
        ).length
      : 0;
  /** Assigns a design to tiles (palette Assign / drop): reports what was placed and what was skipped. */
  const assignTo = useCallback(
    (tiles: TileRef[], designId: string) => {
      const r = editor.assignTiles(tiles, designId);
      if (r.ids.length) setSel({ kind: 'assignment', ids: r.ids });
      const n = `${r.ids.length} rack${r.ids.length === 1 ? '' : 's'} assigned`;
      return { error: r.ids.length === 0, lines: r.skipped.length ? [`${n}; skipped:`, ...r.skipped] : [n] };
    },
    [editor, setSel],
  );
  const selTilesRef = useRef(selTiles);
  selTilesRef.current = selTiles;
  const handlePaletteAssign = useCallback(
    (designId: string) => assignTo(selTilesRef.current, designId),
    [assignTo],
  );
  const handleDropRack = useCallback(
    (designId: string, tile: TileRef) => {
      const r = assignTo([tile], designId);
      if (r.error) alert(r.lines.join('\n'));
    },
    [assignTo],
  );
  const duplicate = (id: string) => {
    const src = layouts.find((l) => l.id === id);
    if (!src) return;
    const copy = { ...structuredClone(src), id: uniqueId(`${src.id}-copy`, layouts.map((x) => x.id)), name: `${src.name} (copy)` };
    upsert('layouts', copy);
    setColoSubSelected(false);
    setMode('plan');
    select('layout', copy.id);
    openTrace(undefined);
  };

  const handleSidebarSelect = (id: string) => {
    const parsedColo = parseColoSidebarId(id);
    if (parsedColo) {
      if (parsedColo.layoutId !== selectedId) select('layout', parsedColo.layoutId);
      const targetKey = coloSessionKey(parsedColo.layoutId);
      const prevColoId = activeColo?.id;
      setColoByLayout((prev) => ({ ...prev, [targetKey]: parsedColo.coloId }));
      setColoSubSelected(true);
      setScoped((cur) => ({
        ...(cur.key === targetKey ? cur : { key: targetKey, coloIds: [], traceSides: {}, sides: {} }),
        coloIds: [parsedColo.coloId],
        ...(parsedColo.layoutId === selectedId && prevColoId !== parsedColo.coloId ? { sel: undefined } : {}),
      }));
      openTrace(undefined);
      return;
    }
    setColoSubSelected(false);
    setMode('plan');
    select('layout', id);
    openTrace(undefined);
  };

  const handleModeChange = (nextMode: 'plan' | 'cabling' | 'tracing') => {
    setMode(nextMode);
    if (nextMode !== 'plan' && layout && activeColo) {
      if (dcOverview && selectedColoIds.length > 0) {
        const targetColoId =
          selectedColoIds.length === 1
            ? selectedColoIds[0]!
            : rememberedColoId && selectedColoIds.includes(rememberedColoId)
              ? rememberedColoId
              : selectedColoIds[0]!;
        setColoByLayout((prev) => ({ ...prev, [layoutSessionKey]: targetColoId }));
        if (activeColo.id !== targetColoId) {
          setSel(undefined);
        }
      }
      setColoSubSelected(true);
    }
    openTrace(undefined);
  };

  const activeColoSidebarId = layout && activeColo ? encodeColoSidebarId(layout.id, activeColo.id) : undefined;
  const sidebarSelectedId = !dcOverview && activeColoSidebarId ? activeColoSidebarId : selectedId;
  const layoutDisplayName = layout ? layout.name.trim() || layout.id : '';
  const canvasTitle = !layout
    ? ''
    : shownTrace
      ? `${layoutDisplayName} — ${shownTrace.name}`
      : dcOverview
        ? layoutDisplayName
        : layout.colos.length > 1 && activeColo
          ? `${layoutDisplayName} › ${activeColo.name.trim() || activeColo.id}`
          : layoutDisplayName;

  const fitKey = !layout
    ? undefined
    : shownTrace
      ? `${layout.id}:trace:${shownTrace.id}`
      : dcOverview
        ? `${layout.id}:dc:${layout.colos.length}:${layout.viewRotation ?? 0}`
        : activeColo
          ? `${layout.id}:${activeColo.id}:${activeColo.room.widthMm}x${activeColo.room.depthMm}:${layout.viewRotation ?? 0}`
          : `${layout.id}:empty`;

  const drawingWidthPx =
    layout && !shownTrace && !dcOverview && activeColo
      ? coloDrawingWidthPx(activeColo, layout.viewRotation ?? 0)
      : undefined;

  const exportName = !layout
    ? ''
    : shownTrace
      ? `${layout.id}-${shownTrace.id}`
      : dcOverview
        ? layout.id
        : activeColo && (coloSubSelected || layout.colos.length > 1)
          ? `${layout.id}-${activeColo.id}`
          : layout.id;

  const exportCtxRef = useRef({
    lib,
    designs,
    layout,
    derived,
    shownTrace,
    dcOverview,
    activeColo,
    editor,
    sel,
    setSel,
    crossSides,
    hiddenView,
  });
  exportCtxRef.current = {
    lib,
    designs,
    layout,
    derived,
    shownTrace,
    dcOverview,
    activeColo,
    editor,
    sel,
    setSel,
    crossSides,
    hiddenView,
  };
  const handleRenderExportSvg = useCallback((zoom: number) => {
    const ctx = exportCtxRef.current;
    if (!ctx.layout || ctx.shownTrace || ctx.dcOverview || !ctx.activeColo || zoom > LOD_ZOOM_THRESHOLD) {
      return undefined;
    }
    return (
      <LayoutCanvas
        lib={ctx.lib}
        designs={ctx.designs}
        layout={ctx.layout}
        derived={ctx.derived}
        zoom={1}
        forExport
        coloId={ctx.activeColo.id}
        editor={ctx.editor}
        selection={ctx.sel}
        onSelect={ctx.setSel}
        crossSides={ctx.crossSides}
        hidden={ctx.hiddenView as ReadonlySet<LayoutViewItem>}
      />
    );
  }, []);

  return (
    <ModuleLayout
      module="layout"
      sidebar={
        <Sidebar
          title="DC layouts"
          items={sidebarItems}
          filterable
          defaultExpandItems
          selectedId={sidebarSelectedId}
          onSelect={handleSidebarSelect}
          onNew={create}
          onDuplicate={duplicate}
          canDuplicate={(id) => !parseColoSidebarId(id)}
          cannotDuplicateReason="Select a DC layout to duplicate"
          onDelete={(id) => {
            if (parseColoSidebarId(id)) return;
            remove('layouts', id);
            setColoSubSelected(false);
            setMode('plan');
            if (selectedId === id) select('layout', undefined);
          }}
          canDelete={(id) => !parseColoSidebarId(id)}
          cannotDeleteReason="Select a DC layout to delete"
          emptyText="Create a DC layout."
          lower={layout && tracing ? <TraceList layoutId={layout.id} traces={layoutTraces} /> : layout && <RackPalette lib={lib} designs={rackDesigns} picked={activePicked} onPick={setPicked}
            freeTiles={freeTiles} onAssign={handlePaletteAssign} />}
        />
      }
      canvas={
        layout ? (
          <CanvasFrame title={canvasTitle}
            exportName={exportName}
            fitKey={fitKey}
            drawingWidthPx={drawingWidthPx}
            renderExportSvg={handleRenderExportSvg}
            toolbar={!shownTrace && (
              <LayoutToolbar layout={layout} coloId={activeColo?.id} editor={editor}
                dcOverview={dcOverview} selectedColoIds={selectedColoIds} onSelectColos={setSelectedColoIds}
                selection={sel} onSelect={setSel} />
            )}
            viewControls={<>
              {shownTrace && (
                <Button variant={hidePass ? 'primary' : 'default'} aria-pressed={hidePass}
                  title={hidePass ? 'Show fiber housings / patch panels again' : 'Hide fiber housings / patch panels: link straight through them'}
                  onClick={() => setHidePass(!hidePass)}>Hide pass-through</Button>
              )}
              {shownTrace && (
                <Button disabled={!Object.keys(traceOffsets[shownTrace.id] ?? {}).length}
                  title="Put every dragged block back in its automatic place" onClick={() => resetOffsets(shownTrace.id)}>↺ Reset layout</Button>
              )}
              <Segmented label="View mode" value={mode} onChange={handleModeChange} options={[
                { value: 'plan', label: 'Layout', title: 'Layout: edit colos on the DC plan or rows, aisles, trays and racks inside a colo' },
                { value: 'cabling', label: 'Cabling', title: 'Cabling: cross-rack cables between racks (A / B sides in the right panel)' },
                { value: 'tracing', label: 'Tracing', title: 'Topo tracing: trace what is connected from an A side, optionally to a B side' },
              ]} />
              {!shownTrace && (
                <CheckMenu label="View" items={LAYOUT_VIEW_ITEMS} hidden={hiddenView} onChange={setHiddenView} noBulk compact
                  title="Show or hide trays, floating trays, row labels and cable traces (drawing only; cables keep following hidden trays)" />
              )}
              {!shownTrace && <LayoutViewControls editor={editor} />}
            </>}>
            {(ref, zoom) => shownTrace ? (
              <TraceView ref={ref} lib={lib} designs={designs} layout={layout} trace={shownTrace} />
            ) : dcOverview || !activeColo ? (
              <DcCanvas
                ref={ref}
                lib={lib}
                designs={designs}
                layout={layout}
                metrics={dcOverviewMetrics}
                editor={editor}
                selectedColoIds={selectedColoIds}
                onSelectColos={setSelectedColoIds}
                onOpenColo={openColoFloorPlan}
                hidden={hiddenView as ReadonlySet<LayoutViewItem>}
              />
            ) : (
              <LayoutCanvas
                ref={ref}
                lib={lib}
                designs={designs}
                layout={layout}
                derived={derived}
                zoom={zoom}
                coloId={activeColo.id}
                editor={editor}
                selection={sel}
                onSelect={setSel}
                onDropRack={handleDropRack}
                crossSides={crossSides}
                hidden={hiddenView as ReadonlySet<LayoutViewItem>}
              />
            )}
          </CanvasFrame>
        ) : (
          <EmptyCanvas text="Select or create a DC layout." />
        )
      }
      inspector={layout && (tracing
        ? <TracePanel key={layoutSessionKey} lib={lib} designs={designs} layout={layout}
            selectedRackId={sel?.kind === 'assignment' && sel.ids.length === 1 ? sel.ids[0] : undefined}
            sides={traceSides} onSides={setTraceSides} />
        : cabling
        ? <CrossCablingPanel key={layoutSessionKey} lib={lib} designs={designs} layout={layout}
            selectedRackId={sel?.kind === 'assignment' && sel.ids.length === 1 ? sel.ids[0] : undefined}
            sides={sides} onSides={setSides} onChange={editor.setCrossCables} />
        : dcOverview || !activeColo
        ? <DcInspector key={`dc:${layoutSessionKey}`} lib={lib} designs={designs} layout={layout} derived={derived} metrics={dcOverviewMetrics} editor={editor}
            selectedColoIds={selectedColoIds} onSelectColos={setSelectedColoIds} onOpenColo={openColoFloorPlan}
            onRenameId={handleRenameLayoutId} />
        : <LayoutInspector key={layoutSessionKey} lib={lib} designs={designs} layout={layout} derived={derived} coloId={activeColo.id} editor={editor}
            selection={sel} onSelect={setSel} onRenameId={handleRenameLayoutId} />)}
    />
  );
}
