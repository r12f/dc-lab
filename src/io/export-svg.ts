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

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Normalizes static `<svg>` markup to a standalone 100 %-zoom SVG string with `xmlns`, rounded pixel `width`/`height`,
 * inherited `font-family`, `[data-export="skip"]` elements removed, and `var(--…)` tokens resolved to theme colors.
 */
export function prepareStandaloneSvgMarkup(
  rawSvgMarkup: string,
  referenceSvg?: SVGSVGElement | null,
  root: Element = document.documentElement,
): string {
  const trimmed = rawSvgMarkup.trim();
  const openEnd = trimmed.indexOf('>');
  if (!trimmed.startsWith('<svg') || openEnd <= 3) {
    return resolveCssVars(trimmed, root);
  }
  const selfClosing = trimmed[openEnd - 1] === '/';
  const rawAttrs = trimmed.slice(4, selfClosing ? openEnd - 1 : openEnd);
  const bodyAndClose = trimmed.slice(openEnd + 1);

  const attrs = new Map<string, string>();
  const attrRe = /([\w:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    attrs.set(match[1]!, unescapeXmlAttr(match[2]!));
  }

  attrs.set('xmlns', 'http://www.w3.org/2000/svg');
  const vbParts = (attrs.get('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const vbWidth = Number.isFinite(vbParts[2]) ? vbParts[2]! : 0;
  const vbHeight = Number.isFinite(vbParts[3]) ? vbParts[3]! : 0;
  const w = Number(attrs.get('width')) || vbWidth;
  const h = vbWidth ? (w * vbHeight) / vbWidth : vbHeight;
  attrs.set('width', String(Math.round(w)));
  attrs.set('height', String(Math.round(h)));
  attrs.delete('class');
  attrs.delete('style');

  const font = getComputedStyle(referenceSvg ?? root).fontFamily;
  if (font && !attrs.has('font-family')) attrs.set('font-family', font);

  const serializedAttrs = [...attrs.entries()]
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
    .join('');
  const openTag = `<svg${serializedAttrs}${selfClosing ? '/>' : '>'}`;
  const cleanedBody = bodyAndClose.includes('data-export="skip"')
    ? bodyAndClose
        .replace(/<([a-zA-Z][\w:-]*)\b[^>]*\bdata-export="skip"[^>]*\/>/g, '')
        .replace(/<([a-zA-Z][\w:-]*)\b(?![^>]*\/>)[^>]*\bdata-export="skip"[^>]*>[\s\S]*?<\/\1>/g, '')
    : bodyAndClose;
  return resolveCssVars(`${openTag}${cleanedBody}`, root);
}

/** Downloads pre-rendered `<svg>` markup as a standalone `.svg` file in the current theme's colors. */
export function exportSvgMarkup(
  rawSvgMarkup: string,
  filename: string,
  referenceSvg?: SVGSVGElement | null,
): void {
  const markup = prepareStandaloneSvgMarkup(rawSvgMarkup, referenceSvg);
  downloadText(
    filename.endsWith('.svg') ? filename : `${filename}.svg`,
    `<?xml version="1.0" encoding="UTF-8"?>\n${markup}`,
    'image/svg+xml',
  );
}

/** Downloads an <svg> element as a standalone .svg file in the current theme's colors. */
export function exportSvg(svg: SVGSVGElement, filename: string): void {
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
  // carry the computed font over.
  const font = getComputedStyle(svg).fontFamily;
  if (font && !clone.hasAttribute('font-family')) clone.setAttribute('font-family', font);
  const markup = resolveCssVars(new XMLSerializer().serializeToString(clone));
  downloadText(filename.endsWith('.svg') ? filename : `${filename}.svg`, `<?xml version="1.0" encoding="UTF-8"?>\n${markup}`, 'image/svg+xml');
}
