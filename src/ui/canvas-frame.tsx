import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type RefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { exportSvg } from '../io/export-svg';
import { Button } from './button';
import { UndoButton } from './undo-button';
import { useMaximize } from '../state/maximize';
import { useAppStore } from '../state/store';

const CanvasSubbarHostContext = createContext<HTMLElement | null>(null);
const noopSubscribe = () => () => {};
const isClientSnapshot = () => true;
const isServerSnapshot = () => false;

/**
 * Renders view-specific controls in `CanvasFrame`'s docked sub-bar (outside `.canvas-scroll` and CSS `zoom`),
 * falling back to inline rendering when mounted standalone without a `CanvasFrame`.
 */
export function CanvasSubbar({ children }: { children: ReactNode }) {
  const host = useContext(CanvasSubbarHostContext);
  return host ? createPortal(children, host) : <>{children}</>;
}

interface Props {
  title: string;
  exportName: string;
  toolbar?: ReactNode;
  /** View controls placed right before the zoom buttons (e.g. a filter dropdown). */
  viewControls?: ReactNode;
  /**
   * When this changes (and on first show), the zoom fits the drawing's width to the pane (never above 100 %), so
   * a larger drawing shows a smaller zoom level instead of a silently smaller drawing.
   */
  fitKey?: string;
  /** Optional drawing width in px (at 100 % zoom) so `fitZoom` can resolve synchronously before mounting large SVGs. */
  drawingWidthPx?: number;
  /**
   * Optional 100 %-zoom `<svg>` element builder invoked on "Export SVG" when the live canvas `<svg>` omits detail at
   * the current `zoom` (e.g. low-zoom floor-plan LOD). Returning `undefined` exports `svgRef.current` directly.
   */
  renderExportSvg?(zoom: number): ReactElement | undefined;
  children(svgRef: RefObject<SVGSVGElement | null>, zoom: number): ReactNode;
}

/** Zoom steps of the canvas (1 = 100 %). */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** Zoom that fits a drawing of `drawingW` px into `paneW` px: at most 100 %, at least the smallest step. */
export function fitZoom(paneW: number, drawingW: number): number {
  if (!(drawingW > 0) || !(paneW > 0)) return 1;
  return Math.max(ZOOM_STEPS[0], Math.min(1, Math.floor((paneW / drawingW) * 100) / 100));
}

/** Next zoom step in a direction (+1 in, -1 out), clamped to the ends. */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find((z) => z > zoom + 1e-6) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((z) => z < zoom - 1e-6) ?? ZOOM_STEPS[0];
}

/**
 * Canvas area with a toolbar: zoom (− / % / +, Ctrl+wheel), "Export SVG" and maximize. Zoom uses CSS `zoom` on
 * the drawing, so the scroll area grows with it and pointer mapping (getScreenCTM) stays correct.
 */
export function CanvasFrame({ title, exportName, toolbar, viewControls, fitKey, drawingWidthPx, renderExportSvg, children }: Props) {
  const isClient = useSyncExternalStore(noopSubscribe, isClientSnapshot, isServerSnapshot);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const maximized = useMaximize((s) => s.maximized);
  const setMaximized = useMaximize((s) => s.setMaximized);
  const [zoom, setZoom] = useState(1);
  const [appliedFitKey, setAppliedFitKey] = useState<string | undefined>(undefined);
  const [exportPortal, setExportPortal] = useState<{ element: ReactElement; host: HTMLElement } | null>(null);
  const [subbarHost, setSubbarHost] = useState<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  if (fitKey !== appliedFitKey) {
    const paneW = scrollRef.current?.clientWidth ?? 0;
    if (fitKey === undefined) {
      setAppliedFitKey(undefined);
    } else if (paneW > 0 && drawingWidthPx && drawingWidthPx > 0) {
      setAppliedFitKey(fitKey);
      const nextZoom = fitZoom(paneW - 32, drawingWidthPx);
      if (nextZoom !== zoom) setZoom(nextZoom);
    }
  }

  const awaitingInitialFit =
    isClient &&
    fitKey !== undefined &&
    fitKey !== appliedFitKey &&
    Boolean(drawingWidthPx && drawingWidthPx > 0) &&
    scrollRef.current === null;

  // Ctrl+wheel zooms the canvas instead of the page: needs a non-passive native listener (React's onWheel is
  // passive, so preventDefault would not stop the browser zoom).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wheel = (e: globalThis.WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom((z) => stepZoom(z, e.deltaY < 0 ? 1 : -1));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  useLayoutEffect(() => {
    if (fitKey === undefined || fitKey === appliedFitKey) return;
    const el = scrollRef.current;
    const w = drawingWidthPx || Number(svgRef.current?.getAttribute('width'));
    if (!el || !w) return;
    if (!el.clientWidth) {
      if (drawingWidthPx && drawingWidthPx > 0) setAppliedFitKey(fitKey);
      return;
    }
    setAppliedFitKey(fitKey);
    setZoom(fitZoom(el.clientWidth - 32, w));
  }, [fitKey, appliedFitKey, drawingWidthPx]);
  return (
    <div className="canvas-frame">
      <div className="canvas-toolbar">
        <h2 title={title}>{title}</h2>
        {toolbar}
        <Button onClick={() => {
          const fullZoomElement = renderExportSvg?.(zoom);
          if (fullZoomElement) {
            const host = document.createElement('div');
            try {
              flushSync(() => {
                setExportPortal({ element: fullZoomElement, host });
              });
              const detachedSvg = host.querySelector('svg');
              if (detachedSvg) exportSvg(detachedSvg, exportName, svgRef.current);
            } finally {
              flushSync(() => {
                setExportPortal(null);
              });
            }
            return;
          }
          if (svgRef.current) exportSvg(svgRef.current, exportName);
        }}>Export SVG</Button>
        {viewControls}
        <span className="toolbar-zoom">
          <Button aria-label="Zoom out" title="Zoom out (Ctrl+wheel)" disabled={zoom <= ZOOM_STEPS[0]} onClick={() => setZoom((z) => stepZoom(z, -1))}>−</Button>
          <Button aria-label="Reset zoom" title="Reset zoom to 100 %" className="zoom-level" onClick={() => setZoom(1)}>{`${Math.round(zoom * 100)}%`}</Button>
          <Button aria-label="Zoom in" title="Zoom in (Ctrl+wheel)" disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]} onClick={() => setZoom((z) => stepZoom(z, 1))}>+</Button>
          <Button aria-label={maximized ? 'Restore panels' : 'Maximize'} title={maximized ? 'Restore panels (Esc)' : 'Maximize: hide the module tabs and side panels'}
            onClick={() => setMaximized(!maximized)}>{maximized ? '⤡' : '⤢'}</Button>
        </span>
      </div>
      <div className="canvas-subbar" ref={setSubbarHost} />
      <div className="canvas-scroll" ref={scrollRef}>
        <CanvasSubbarHostContext value={subbarHost}>
          {!awaitingInitialFit && <div className="canvas-zoom" style={{ zoom }}>{children(svgRef, zoom)}</div>}
        </CanvasSubbarHostContext>
      </div>
      {exportPortal && createPortal(exportPortal.element, exportPortal.host)}
    </div>
  );
}

export function EmptyCanvas({ text }: { text: string }) {
  const maximized = useMaximize((s) => s.maximized);
  const setMaximized = useMaximize((s) => s.setMaximized);
  const canUndo = useAppStore((s) => s.past.length > 0);
  // Never strand the user in a maximized or empty canvas after deleting the last item.
  return (
    <div className="empty-canvas">
      <div className="empty-canvas-inner">
        <span>{text}</span>
        {(canUndo || maximized) && (
          <span className="toolbar-cluster">
            {canUndo && <UndoButton />}
            {maximized && <Button aria-label="Restore panels" title="Restore panels (Esc)" onClick={() => setMaximized(false)}>⤡</Button>}
          </span>
        )}
      </div>
    </div>
  );
}
