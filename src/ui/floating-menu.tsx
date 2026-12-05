import { useEffect, useRef, type ReactNode } from 'react';
import { isInsideHiddenAncestor, useEscapeLayer } from './escape-layer';

/**
 * Dropdown that floats over the sidebar list (see `.menu`). Closes on a click outside, on Esc,
 * or when the pointer leaves it.
 */
export function FloatingMenu({ onClose, children }: { onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEscapeLayer('menu', true, () => {
    if (isInsideHiddenAncestor(ref.current)) return false;
    onClose();
    return true;
  });
  useEffect(() => {
    const down = (e: MouseEvent) => {
      // Ignore the click that opened it (the "+ New" button toggles the menu itself).
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest('.sidebar-head')) onClose();
    };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [onClose]);
  return <div ref={ref} className="menu" role="menu" onMouseLeave={onClose}>{children}</div>;
}
