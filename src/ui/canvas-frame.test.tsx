import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { render } from '../test/ui';
import { Button } from './button';
import { CanvasFrame, CanvasSubbar } from './canvas-frame';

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
    const zoomHtml = zoomClusterMatch![1]!;
    expect(zoomHtml).toContain('aria-label="Zoom out"');
    expect(zoomHtml).toContain('aria-label="Reset zoom"');
    expect(zoomHtml).toContain('aria-label="Zoom in"');
    expect(zoomHtml).toContain('aria-label="Maximize"');
  });

  it('wraps .canvas-toolbar controls without clipping dropdowns or wrapping button labels', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');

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

    const subbarRule = /(?:^|\n)\.canvas-subbar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(subbarRule).toContain('min-width: 0');
    expect(css).toContain('.canvas-subbar:empty { display: none; }');

    const cablingBarRule = /(?:^|\n)\.cabling-bar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(cablingBarRule).toContain('flex-wrap: wrap');
    expect(cablingBarRule).toContain('min-width: 0');

    const cablingFieldRule = /(?:^|\n)\.cabling-bar\s+\.field\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(cablingFieldRule).toContain('min-width: 0');
    expect(cablingFieldRule).toContain('max-width: 100%');

    const cablingBtnRule = /(?:^|\n)\.cabling-bar\s+\.btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(cablingBtnRule).toContain('white-space: nowrap');
  });

  it('portals CanvasSubbar content out of .canvas-scroll and falls back inline when rendered standalone', async () => {
    const view = await render(
      <CanvasFrame title="Rack" exportName="rack">
        {(svgRef) => (
          <div>
            <CanvasSubbar>
              <div className="subbar-probe">Docked tools</div>
            </CanvasSubbar>
            <svg ref={svgRef} />
          </div>
        )}
      </CanvasFrame>,
    );

    const frame = view.container.querySelector('.canvas-frame')!;
    const subbar = frame.querySelector('.canvas-subbar')!;
    const probe = frame.querySelector('.subbar-probe')!;
    expect(probe.closest('.canvas-subbar') === subbar).toBe(true);
    expect(probe.closest('.canvas-scroll') === null).toBe(true);

    const standaloneHtml = renderToStaticMarkup(
      <div className="standalone">
        <CanvasSubbar>
          <div className="subbar-probe">Inline tools</div>
        </CanvasSubbar>
      </div>,
    );
    expect(standaloneHtml).toContain('Inline tools');
  });
});
