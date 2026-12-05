import { useEffect, useRef } from 'react';
import { useAppStore } from '../state/store';
import { useMaximize } from '../state/maximize';
import { MODULES } from './modules';
import { TopBar } from './top-bar';
import { useApplyTheme } from '../theme/use-theme';
import { usePreferences } from '../state/preferences';

function hasOpenDialog(
  node: {
    querySelector?(selector: string): unknown;
    getAttribute?(name: string): string | null;
    childNodes?: ArrayLike<unknown>;
  } | null,
): boolean {
  if (!node) return false;
  if (typeof node.querySelector === 'function') return node.querySelector('[role="dialog"]') !== null;
  if (node.getAttribute?.('role') === 'dialog') return true;
  const children = node.childNodes;
  if (!children) return false;
  for (let i = 0; i < children.length; i += 1) {
    if (hasOpenDialog(children[i] as typeof node)) return true;
  }
  return false;
}

export function App() {
  useApplyTheme();
  const appRef = useRef<HTMLDivElement | null>(null);
  const tab = useAppStore((s) => s.tab);
  const Active = (MODULES.find((m) => m.id === tab) ?? MODULES[0]).component;
  const maximized = useMaximize((s) => s.maximized);
  const setMaximized = useMaximize((s) => s.setMaximized);
  // Esc restores the normal layout (unless a modal dialog is open to handle Esc first).
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || hasOpenDialog(appRef.current)) return;
      setMaximized(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [maximized, setMaximized]);
  // Ctrl+[ / Ctrl+] collapse or expand the sidebar / inspector.
  const togglePane = usePreferences((s) => s.togglePane);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key === '[') { e.preventDefault(); togglePane('sidebar'); }
      else if (e.key === ']') { e.preventDefault(); togglePane('inspector'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePane]);
  return (
    <div ref={appRef} className={`app${maximized ? ' maximized' : ''}`}>
      <TopBar hidden={maximized} />
      <Active />
    </div>
  );
}
