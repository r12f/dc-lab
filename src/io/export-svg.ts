import { downloadText } from './download';

/** Replaces every `var(--name)` with its computed value so the SVG renders standalone. */
function resolveCssVars(markup: string, root: Element = document.documentElement): string {
  const style = getComputedStyle(root);
  const cache = new Map<string, string>();
  return markup.replace(/var\((--[\w-]+)\)/g, (m, name: string) => {
    let resolved = cache.get(name);
    if (resolved === undefined) {
      resolved = style.getPropertyValue(name).trim() || m;
      cache.set(name, resolved);
    }
    return resolved;
  });
}

/** Downloads an `<svg>` element as a standalone `.svg` file in the current theme's colors. */
export function exportSvg(
  svg: SVGSVGElement,
  filename: string,
  styleSourceSvg?: SVGSVGElement | null,
): void {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.querySelectorAll('[data-export="skip"]').forEach((n) => n.remove());
  // Same size as the drawing at 100 % zoom: its own width attribute (viewBox units can be millimetres), height
  // from the viewBox aspect.
  const vb = svg.viewBox.baseVal;
  const w = Number(svg.getAttribute('width')) || vb.width;
  clone.setAttribute('width', String(Math.round(w)));
  clone.setAttribute('height', String(Math.round(vb.width ? (w * vb.height) / vb.width : vb.height)));
  clone.removeAttribute('class');
  clone.removeAttribute('style');
  // Text inherits the app's font from page CSS; a standalone file has none (viewers fall back to a serif), so
  // carry the computed font over (reading from the attached `styleSourceSvg` when `svg` was rendered detached).
  const font = getComputedStyle(styleSourceSvg ?? svg).fontFamily;
  if (font && !clone.hasAttribute('font-family')) clone.setAttribute('font-family', font);
  const markup = resolveCssVars(new XMLSerializer().serializeToString(clone));
  downloadText(filename.endsWith('.svg') ? filename : `${filename}.svg`, `<?xml version="1.0" encoding="UTF-8"?>\n${markup}`, 'image/svg+xml');
}
