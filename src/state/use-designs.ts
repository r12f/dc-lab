import { useCallback, useMemo } from 'react';
import type { RackDesign } from '../domain/design/types';
import { useAppStore } from './store';

/** Lookup function for rack designs in the current project. */
export function useDesignLookup(): (id: string) => RackDesign | undefined {
  const designs = useAppStore((s) => s.project.rackDesigns);
  const byId = useMemo(() => new Map(designs.map((d) => [d.id, d])), [designs]);
  return useCallback((id: string) => byId.get(id), [byId]);
}
