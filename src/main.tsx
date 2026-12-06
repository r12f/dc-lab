import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/app';
import { loadBuiltinCatalog } from './catalog/loader';
import './styles/app.css';
import { applyTheme } from './theme/css-vars';
import { resolveTheme } from './theme/registry';
import { systemScheme } from './theme/system-scheme';
import { usePreferences } from './state/preferences';

// Apply before first render to avoid a flash of the wrong theme.
applyTheme(resolveTheme(usePreferences.getState().themeId, systemScheme()));

const root = createRoot(document.getElementById('root')!);

root.render(
  <StrictMode>
    <div className="app-loading" role="status" aria-live="polite">
      Loading catalog…
    </div>
  </StrictMode>,
);

void loadBuiltinCatalog()
  .then(({ errors }) => {
    root.render(
      <StrictMode>
        <App catalogErrors={errors} />
      </StrictMode>,
    );
  })
  .catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    root.render(
      <StrictMode>
        <App catalogErrors={[{ kind: 'optics', file: 'catalog', reason }]} />
      </StrictMode>,
    );
  });
