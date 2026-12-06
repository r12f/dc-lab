import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeDom, restoreFakeDomGlobals } from '../test/dom';
import { exportSvg } from './export-svg';

afterEach(() => {
  restoreFakeDomGlobals();
  vi.restoreAllMocks();
});

describe('exportSvg', () => {
  it('uses the attached reference SVG font-family, resolves CSS vars, and strips [data-export="skip"]', async () => {
    const { doc } = installFakeDom();
    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:test-${exportedBlobs.length}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const detachedSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    detachedSvg.setAttribute('viewBox', '-1200 -1200 22400 18400');
    detachedSvg.setAttribute('width', '2240');
    detachedSvg.setAttribute('class', 'drawing');
    detachedSvg.setAttribute('style', 'zoom:0.35');

    const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', '0');
    rect.setAttribute('y', '0');
    rect.setAttribute('width', '20000');
    rect.setAttribute('height', '16000');
    rect.setAttribute('fill', 'var(--canvas-slot)');
    detachedSvg.appendChild(rect);

    const skipHandle = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    skipHandle.setAttribute('data-export', 'skip');
    const skipTitle = doc.createElementNS('http://www.w3.org/2000/svg', 'title');
    skipTitle.textContent = 'Drag';
    skipHandle.appendChild(skipTitle);
    detachedSvg.appendChild(skipHandle);

    const label = doc.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.setAttribute('fill', 'var(--canvas-ink)');
    label.textContent = 'Row 1';
    detachedSvg.appendChild(label);

    const attachedRefSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    exportSvg(detachedSvg as unknown as SVGSVGElement, 'colo-export', attachedRefSvg as unknown as SVGSVGElement);

    expect(exportedBlobs).toHaveLength(1);
    const out = await exportedBlobs[0]!.text();
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('width="2240"');
    expect(out).toContain('height="1840"');
    expect(out).toContain('viewBox="-1200 -1200 22400 18400"');
    expect(out).toContain('font-family="Inter, system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif"');
    expect(out).not.toContain('class="drawing"');
    expect(out).not.toContain('style="zoom:0.35"');
    expect(out).not.toContain('data-export="skip"');
    expect(out).not.toContain('<title>Drag</title>');
    expect(out).not.toContain('var(--');
    expect(out).toContain('fill="#f9fafb"');
    expect(out).toContain('fill="#111827"');
  });
});
