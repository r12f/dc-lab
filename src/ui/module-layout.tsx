import type { ReactNode } from 'react';
import { DEFAULT_INSPECTOR_WIDTHS, DEFAULT_PANES, inspectorWidthFor, usePreferences } from '../state/preferences';
import { Splitter } from './splitter';
import { useMaximize } from '../state/maximize';

interface Props {
  sidebar: ReactNode;
  canvas: ReactNode;
  inspector?: ReactNode;
  /** Module id: lets a module keep its own inspector width (Rack Designer and DC Layout default wider for their BOMs). */
  module?: string;
}

const RAIL = 28;

/** Three-pane module layout: sidebar | canvas | inspector, with resizable, collapsible side panes. */
export function ModuleLayout({ sidebar, canvas, inspector, module }: Props) {
  const panes = usePreferences((s) => s.panes);
  const maximized = useMaximize((s) => s.maximized);
  const setPaneWidth = usePreferences((s) => s.setPaneWidth);
  const widths = usePreferences((s) => s.inspectorWidths);
  const setInspectorWidth = usePreferences((s) => s.setInspectorWidth);
  const inspectorW = inspectorWidthFor(module, panes, widths);
  const own = !!module && (module in widths || module in DEFAULT_INSPECTOR_WIDTHS);
  const resizeInspector = (px: number) => (own ? setInspectorWidth(module!, px) : setPaneWidth('inspector', px));
  const resetInspector = () => (own ? setInspectorWidth(module!, undefined) : setPaneWidth('inspector', DEFAULT_PANES.inspector));
  // The canvas keeps at least 240px; side panes shrink to fit narrow windows instead of overflowing.
  const collapsed = usePreferences((s) => s.collapsed);
  const togglePane = usePreferences((s) => s.togglePane);
  // Collapsed panes become a thin rail (RAIL px) holding the expand button.
  const sideCol = collapsed.sidebar ? `${RAIL}px` : `minmax(0, ${panes.sidebar}px)`;
  const inspCol = collapsed.inspector ? `${RAIL}px` : `minmax(0, ${inspectorW}px)`;
  const columns = maximized ? '1fr' : `${sideCol} 0 minmax(240px, 1fr)${inspector ? ` 0 ${inspCol}` : ''}`;
  const showSide = !maximized && !collapsed.sidebar;
  const showInsp = !maximized && !!inspector && !collapsed.inspector;
  return (
    <div className="module" style={{ gridTemplateColumns: columns }}>
      {/* Hidden or maximized panes stay mounted inside stable keyed wrappers so canvas and pane state survive. */}
      <div key="sidebar-pane" className="pane-wrap" hidden={!showSide}>
        <aside className="sidebar" hidden={!showSide}>{sidebar}</aside>
        <button type="button" className="pane-toggle pane-toggle-left" title="Collapse sidebar (Ctrl+[)" aria-label="Collapse sidebar"
          onClick={() => togglePane('sidebar')}>«</button>
      </div>
      {!maximized && !showSide && (
        <button key="sidebar-rail" type="button" className="pane-rail pane-rail-left" title="Expand sidebar (Ctrl+[)" aria-label="Expand sidebar"
          onClick={() => togglePane('sidebar')}><b>»</b><span>Sidebar</span></button>
      )}
      {!maximized && (showSide ? (
        <Splitter key="sidebar-splitter" label="Sidebar width" width={panes.sidebar} direction={1}
          onResize={(px) => setPaneWidth('sidebar', px)} onReset={() => setPaneWidth('sidebar', DEFAULT_PANES.sidebar)} />
      ) : <span key="sidebar-splitter-gap" />)}
      <main key="canvas-pane" className="canvas-pane">{canvas}</main>
      {inspector && !maximized && (showInsp ? (
        <Splitter key="inspector-splitter" label="Inspector width" width={inspectorW} direction={-1} onResize={resizeInspector} onReset={resetInspector} />
      ) : <span key="inspector-splitter-gap" />)}
      {inspector && (
        <div key="inspector-pane" className="pane-wrap" hidden={!showInsp}>
          <aside className="inspector" hidden={!showInsp}>{inspector}</aside>
          <button type="button" className="pane-toggle pane-toggle-right" title="Collapse inspector (Ctrl+])" aria-label="Collapse inspector"
            onClick={() => togglePane('inspector')}>»</button>
        </div>
      )}
      {inspector && !maximized && !showInsp && (
        <button key="inspector-rail" type="button" className="pane-rail pane-rail-right" title="Expand inspector (Ctrl+])" aria-label="Expand inspector"
          onClick={() => togglePane('inspector')}><b>«</b><span>Inspector</span></button>
      )}
    </div>
  );
}
