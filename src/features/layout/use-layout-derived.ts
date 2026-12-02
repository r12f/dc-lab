import { useRef } from 'react';
import { buildLayoutDerived, type LayoutDerived } from '../../domain/layout/derived';
import type { DesignLookup } from '../../domain/layout/tiles';
import type { DcLayout } from '../../domain/layout/types';
import type { Library } from '../../domain/library/library';

/** Incrementally maintains `LayoutDerived` across edits to `layout` with structural sharing across rows and colos. */
export function useLayoutDerived(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout | undefined,
): LayoutDerived | undefined {
  const prevRef = useRef<LayoutDerived | undefined>(undefined);
  if (!layout) {
    prevRef.current = undefined;
    return undefined;
  }
  const next = buildLayoutDerived(lib, designs, layout, prevRef.current);
  prevRef.current = next;
  return next;
}
