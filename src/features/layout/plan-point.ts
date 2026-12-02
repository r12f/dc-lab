import type { Rect, ViewRotation } from '../../domain/layout/types';
import { toSvgPoint } from '../../io/svg-point';

function parseSvgScale(svg: SVGSVGElement): { vbX: number; vbY: number; pxPerMm: number } {
  const vbRaw = svg.getAttribute('viewBox');
  const parts = vbRaw ? vbRaw.trim().split(/\s+/).map(Number) : [];
  const vbX = Number.isFinite(parts[0]) ? parts[0]! : -1200;
  const vbY = Number.isFinite(parts[1]) ? parts[1]! : -1200;
  const vbW = Number.isFinite(parts[2]) && parts[2]! > 0 ? parts[2]! : 0;
  const widthAttr = Number(svg.getAttribute('width'));
  const pxPerMm = widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 0.1;
  return { vbX, vbY, pxPerMm };
}

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  if (typeof DOMRect === 'function') {
    return new DOMRect(left, top, width, height);
  }
  return {
    x: left,
    y: top,
    width,
    height,
    left,
    top,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Converts viewport `(clientX, clientY)` into north-up plan millimetres `(x, y)`, with a viewBox fallback for headless/Node tests. */
export function resolvePlanPoint(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number,
  rotation: ViewRotation = 0,
  roomWidthMm = 0,
  roomDepthMm = 0,
): { x: number; y: number } {
  const planEl = (svg.querySelector('[data-plan]') as SVGGraphicsElement | null) ?? svg;
  if (typeof planEl.getScreenCTM === 'function' && planEl.getScreenCTM()) {
    return toSvgPoint(planEl, clientX, clientY);
  }
  const { vbX, vbY, pxPerMm } = parseSvgScale(svg);
  const sx = vbX + clientX / pxPerMm;
  const sy = vbY + clientY / pxPerMm;
  switch (rotation) {
    case 90:
      return { x: sy, y: roomDepthMm - sx };
    case 180:
      return { x: roomWidthMm - sx, y: roomDepthMm - sy };
    case 270:
      return { x: roomWidthMm - sy, y: sx };
    default:
      return { x: sx, y: sy };
  }
}

/** Converts north-up plan millimetres `(x, y)` into viewport `(clientX, clientY)` using `getScreenCTM()` or the SVG viewBox scale. */
export function planPointToClient(
  svg: SVGSVGElement,
  planX: number,
  planY: number,
  rotation: ViewRotation = 0,
  roomWidthMm = 0,
  roomDepthMm = 0,
): { clientX: number; clientY: number } {
  const planEl = (svg.querySelector('[data-plan]') as SVGGraphicsElement | null) ?? svg;
  if (typeof planEl.getScreenCTM === 'function') {
    const ctm = planEl.getScreenCTM();
    if (ctm && typeof DOMPoint === 'function') {
      const p = new DOMPoint(planX, planY).matrixTransform(ctm);
      return { clientX: p.x, clientY: p.y };
    }
  }
  const { vbX, vbY, pxPerMm } = parseSvgScale(svg);
  let sx = planX;
  let sy = planY;
  switch (rotation) {
    case 90:
      sx = roomDepthMm - planY;
      sy = planX;
      break;
    case 180:
      sx = roomWidthMm - planX;
      sy = roomDepthMm - planY;
      break;
    case 270:
      sx = planY;
      sy = roomWidthMm - planX;
      break;
  }
  return { clientX: (sx - vbX) * pxPerMm, clientY: (sy - vbY) * pxPerMm };
}

/** Projects a plan-space `Rect` to its viewport `DOMRect` (used for rack hover tooltips when racks are drawn as compound `<path>`s). */
export function planRectToScreenBox(
  svg: SVGSVGElement | null,
  rect: Rect,
  rotation: ViewRotation = 0,
  roomWidthMm = 0,
  roomDepthMm = 0,
): DOMRect {
  if (!svg) return makeDomRect(0, 0, 0, 0);
  const p0 = planPointToClient(svg, rect.x + 30, rect.y + 30, rotation, roomWidthMm, roomDepthMm);
  const p1 = planPointToClient(
    svg,
    rect.x + rect.widthMm - 30,
    rect.y + rect.depthMm - 30,
    rotation,
    roomWidthMm,
    roomDepthMm,
  );
  const left = Math.min(p0.clientX, p1.clientX);
  const right = Math.max(p0.clientX, p1.clientX);
  const top = Math.min(p0.clientY, p1.clientY);
  const bottom = Math.max(p0.clientY, p1.clientY);
  return makeDomRect(left, top, right - left, bottom - top);
}
