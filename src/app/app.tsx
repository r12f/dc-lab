import { useEffect } from 'react';
import { getBuiltinCatalogErrors, type CatalogLoadError } from '../catalog';
import { useAppStore } from '../state/store';
import { useMaximize } from '../state/maximize';
import { CatalogErrorBanner } from './catalog-error-banner';
import { MODULES } from './modules';
import { TopBar } from './top-bar';
import { useApplyTheme } from '../theme/use-theme';
import { usePreferences } from '../state/preferences';
import { useEscapeLayer } from '../ui/escape-layer';
import { useDisableNumberInputWheel } from '../ui/number-input-wheel';
import { useUndoRedoShortcuts } from '../ui/undo-redo-shortcuts';

export interface AppProps {
  catalogErrors?: readonly CatalogLoadError[];
}

export function App({ catalogErrors }: AppProps = {}) {
  useApplyTheme();
  useUndoRedoShortcuts();
  useDisableNumberInputWheel();
  const tab = useAppStore((s) => s.tab);
  const Active = (MODULES.find((m) => m.id === tab) ?? MODULES[0]).component;
  const maximized = useMaximize((s) => s.maximized);
  const setMaximized = useMaximize((s) => s.setMaximized);
  const activeCatalogErrors = catalogErrors ?? getBuiltinCatalogErrors();
  // Esc restores the normal layout once any open modal dialog, menu, or tooltip above it is dismissed.
  useEscapeLayer('maximize', maximized, () => {
    setMaximized(false);
  });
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
    <div className={`app${maximized ? ' maximized' : ''}`}>
      <TopBar hidden={maximized} />
      <CatalogErrorBanner errors={activeCatalogErrors} />
      <Active />
    </div>
  );
}
