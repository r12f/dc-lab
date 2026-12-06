import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CanvasFrame } from '../../ui/canvas-frame';
import { Button } from '../../ui/button';

describe('CanvasFrame toolbar wrapping and overflow safety', () => {
  it('keeps heading tooltip, groups zoom and maximize controls in .toolbar-zoom, and omits bare spacer/separator nodes', () => {
    const html = renderToStaticMarkup(
      <CanvasFrame
        title="Very Long Rack Design Title"
        exportName="rack"
        toolbar={<Button>Action</Button>}
        viewControls={<Button>Views 3/3 ▾</Button>}
      >
        {(svgRef) => <svg ref={svgRef} />}
      </CanvasFrame>,
    );

    expect(html).toContain('<div class="canvas-toolbar">');
    expect(html).toContain('<h2 title="Very Long Rack Design Title">Very Long Rack Design Title</h2>');
    expect(html).not.toContain('class="spacer"');
    expect(html).not.toContain('class="toolbar-sep"');

    const zoomClusterMatch = /<span class="toolbar-zoom">([\s\S]*?)<\/span>/.exec(html);
    expect(zoomClusterMatch, 'expected zoom and maximize controls grouped inside .toolbar-zoom').not.toBeNull();
    const zoomHtml = zoomClusterMatch![1];
    expect(zoomHtml).toContain('aria-label="Zoom out"');
    expect(zoomHtml).toContain('aria-label="Reset zoom"');
    expect(zoomHtml).toContain('aria-label="Zoom in"');
    expect(zoomHtml).toContain('aria-label="Maximize"');
  });

  it('wraps .canvas-toolbar controls without clipping dropdowns or wrapping button labels', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../../styles/app.css', import.meta.url), 'utf8');

    const toolbarRule = /(?:^|\n)\.canvas-toolbar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(toolbarRule).toContain('display: flex');
    expect(toolbarRule).toContain('flex-wrap: wrap');
    expect(toolbarRule).toContain('justify-content: flex-end');
    expect(toolbarRule).toContain('min-width: 0');
    expect(toolbarRule).not.toMatch(/overflow(?:-x)?\s*:\s*(?:hidden|auto|scroll)/);

    const headingRule = /(?:^|\n)\.canvas-toolbar\s+h2\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(headingRule).toContain('margin-right: auto');
    expect(headingRule).toContain('min-width: 0');
    expect(headingRule).toContain('max-width: 100%');
    expect(headingRule).toContain('text-overflow: ellipsis');
    expect(headingRule).toContain('white-space: nowrap');

    const btnRule = /(?:^|\n)\.canvas-toolbar\s+\.btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(btnRule).toContain('white-space: nowrap');
    expect(btnRule).toContain('flex: none');

    const groupRule = /(?:^|\n)\.canvas-toolbar\s+\.toolbar-group\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(groupRule).toContain('min-width: 0');
    expect(groupRule).toContain('max-width: 100%');

    const clusterRule = /(?:^|\n)\.toolbar-zoom,\s*\.toolbar-cluster\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(clusterRule).toContain('display: inline-flex');
    expect(clusterRule).toContain('flex: none');

    expect(css).not.toContain('.toolbar-sep');
  });
});
