import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '../test/ui';
import { hasActiveEscapeLayer, useEscapeLayer } from './escape-layer';

function EscapeProbe({ onEscape }: { onEscape: () => void }) {
  useEscapeLayer('selection', true, () => {
    onEscape();
  });
  return <div />;
}

describe('useEscapeLayer target fallback', () => {
  it('falls back to document keydown listeners when window.addEventListener is unavailable', async () => {
    let calls = 0;
    const { doc, rerender, unmount } = await render(<div />);
    const origAdd = doc.defaultView.addEventListener;
    doc.defaultView.addEventListener = undefined;
    try {
      rerender(
        <EscapeProbe
          onEscape={() => {
            calls += 1;
          }}
        />,
      );
      expect(hasActiveEscapeLayer('selection')).toBe(true);
      act(() => {
        doc.body.dispatch('keydown', { key: 'Escape', bubbles: true });
      });
      expect(calls).toBe(1);
    } finally {
      unmount();
      doc.defaultView.addEventListener = origAdd;
    }
  });
});
