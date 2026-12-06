import { useState } from 'react';
import type { CatalogLoadError } from '../catalog';
import { Button } from '../ui/button';

export interface CatalogErrorBannerProps {
  errors: readonly CatalogLoadError[];
}

export function CatalogErrorBanner({ errors }: CatalogErrorBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  if (errors.length === 0 || dismissed) return null;

  return (
    <div className="catalog-error-banner" role="alert">
      <div className="catalog-error-content">
        <strong>Built-in catalog could not be fully loaded.</strong>
        <ul className="catalog-error-list">
          {errors.map((err) => (
            <li key={err.file}>
              <code>{err.file}</code>: {err.reason}
            </li>
          ))}
        </ul>
      </div>
      <Button
        variant="ghost"
        className="btn-icon"
        aria-label="Dismiss catalog error"
        title="Dismiss"
        onClick={() => setDismissed(true)}
      >
        ✕
      </Button>
    </div>
  );
}
