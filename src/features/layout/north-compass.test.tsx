import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDoor } from '../../domain/layout/doors';
import { newColo, newLayout, newRow } from '../../domain/layout/factory';
import { updateColo, type DcLayout, type ViewRotation } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import { click, clickButton, renderModule } from '../../test/ui';
import { DcCanvas } from './dc-canvas';
import { LayoutCanvas } from './layout-canvas';
import type { LayoutEditor } from './use-layout-editor';

const noopEditor = {} as unknown as LayoutEditor;

type Mat2D = readonly [number, number, number, number, number, number];
const IDENTITY_MAT: Mat2D = [1, 0, 0, 1, 0, 0];

function mulMat(m1: Mat2D, m2: Mat2D): Mat2D {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function parseSvgTransform(attr: string | undefined): Mat2D {
  if (!attr) return IDENTITY_MAT;
  let cur = IDENTITY_MAT;
  const opRe = /(translate|scale|rotate)\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(attr)) !== null) {
    const kind = m[1]!;
    const nums = m[2]!.trim().split(/[\s,]+/).map(Number);
    if (kind === 'translate') {
      cur = mulMat(cur, [1, 0, 0, 1, nums[0] ?? 0, nums[1] ?? 0]);
    } else if (kind === 'scale') {
      const sx = nums[0] ?? 1;
      cur = mulMat(cur, [sx, 0, 0, nums[1] ?? sx, 0, 0]);
    } else if (kind === 'rotate') {
      const deg = nums[0] ?? 0;
      const cx = nums[1] ?? 0;
      const cy = nums[2] ?? 0;
      const rad = (deg * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad)) < 1e-12 ? 0 : Math.cos(rad);
      const sin = Math.abs(Math.sin(rad)) < 1e-12 ? 0 : Math.sin(rad);
      let rot: Mat2D = [cos, sin, -sin, cos, 0, 0];
      if (cx !== 0 || cy !== 0) {
        rot = mulMat(mulMat([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
      }
      cur = mulMat(cur, rot);
    }
  }
  return cur;
}

function applyMat(m: Mat2D, x: number, y: number): { x: number; y: number } {
  const [a, b, c, d, e, f] = m;
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

function normalizeVec(dx: number, dy: number): { dx: number; dy: number } {
  const len = Math.hypot(dx, dy);
  expect(len).toBeGreaterThan(0);
  const nx = dx / len;
  const ny = dy / len;
  return {
    dx: Math.abs(nx) < 1e-9 ? 0 : nx,
    dy: Math.abs(ny) < 1e-9 ? 0 : ny,
  };
}

interface CompassGeometry {
  viewBox: { x: number; y: number; w: number; h: number };
  planMat: Mat2D;
  compassMat: Mat2D;
  textMat: Mat2D;
  arrowUnitVec: { dx: number; dy: number };
  planNorthUnitVec: { dx: number; dy: number };
  tipSvg: { x: number; y: number };
  notchSvg: { x: number; y: number };
  labelCenterSvg: { x: number; y: number };
  labelRightUnitVec: { dx: number; dy: number };
  labelDownUnitVec: { dx: number; dy: number };
}

function extractCompassAndPlanGeometry(svgMarkup: string): CompassGeometry {
  const vbMatch = svgMarkup.match(/viewBox="([^"]+)"/);
  expect(vbMatch).not.toBeNull();
  const vbParts = vbMatch![1]!.trim().split(/\s+/).map(Number);
  const viewBox = { x: vbParts[0]!, y: vbParts[1]!, w: vbParts[2]!, h: vbParts[3]! };

  const planMatch = svgMarkup.match(/<g data-plan=""(?:\s+transform="([^"]+)")?>/);
  expect(planMatch).not.toBeNull();
  const planMat = parseSvgTransform(planMatch![1]);

  const compassMatch = svgMarkup.match(
    /<g(?:[^>]*?\s)?transform="([^"]+)"[^>]*><path d="M0,-200 L90,60 L0,10 L-90,60 Z"[^>]*?(?:\/>|><\/path>)<text([^>]*)>N<\/text><\/g>/,
  );
  expect(compassMatch).not.toBeNull();
  const compassMat = parseSvgTransform(compassMatch![1]);
  const textAttrs = compassMatch![2]!;
  const textTfMatch = textAttrs.match(/transform="([^"]+)"/);
  const textMat = mulMat(compassMat, parseSvgTransform(textTfMatch?.[1]));

  const notchSvg = applyMat(compassMat, 0, 10);
  const tipSvg = applyMat(compassMat, 0, -200);
  const arrowUnitVec = normalizeVec(tipSvg.x - notchSvg.x, tipSvg.y - notchSvg.y);

  const planSouthPt = applyMat(planMat, 1000, 2000);
  const planNorthPt = applyMat(planMat, 1000, 1000);
  const planNorthUnitVec = normalizeVec(planNorthPt.x - planSouthPt.x, planNorthPt.y - planSouthPt.y);

  const labelCenterSvg = applyMat(textMat, 0, 160);
  const labelRightPt = applyMat(textMat, 100, 160);
  const labelDownPt = applyMat(textMat, 0, 260);
  const labelRightUnitVec = normalizeVec(labelRightPt.x - labelCenterSvg.x, labelRightPt.y - labelCenterSvg.y);
  const labelDownUnitVec = normalizeVec(labelDownPt.x - labelCenterSvg.x, labelDownPt.y - labelCenterSvg.y);

  return {
    viewBox,
    planMat,
    compassMat,
    textMat,
    arrowUnitVec,
    planNorthUnitVec,
    tipSvg,
    notchSvg,
    labelCenterSvg,
    labelRightUnitVec,
    labelDownUnitVec,
  };
}

const EXPECTED_SCREEN_NORTH: Record<ViewRotation, { dx: number; dy: number }> = {
  0: { dx: 0, dy: -1 },
  90: { dx: 1, dy: 0 },
  180: { dx: 0, dy: 1 },
  270: { dx: -1, dy: 0 },
};

function assertCompassMatchesPlanNorth(svgMarkup: string, rotation: ViewRotation): CompassGeometry {
  const g = extractCompassAndPlanGeometry(svgMarkup);
  const expected = EXPECTED_SCREEN_NORTH[rotation];
  expect(g.planNorthUnitVec).toEqual(expected);
  expect(g.arrowUnitVec).toEqual(expected);
  expect(g.labelRightUnitVec).toEqual({ dx: 1, dy: 0 });
  expect(g.labelDownUnitVec).toEqual({ dx: 0, dy: 1 });

  const compassOrigin = applyMat(g.compassMat, 0, 0);
  const labelFromOrigin = { x: g.labelCenterSvg.x - compassOrigin.x, y: g.labelCenterSvg.y - compassOrigin.y };
  expect(labelFromOrigin.x * expected.dx + labelFromOrigin.y * expected.dy).toBeLessThan(0);

  for (const pt of [g.tipSvg, g.notchSvg, g.labelCenterSvg]) {
    expect(pt.x).toBeGreaterThan(g.viewBox.x);
    expect(pt.x).toBeLessThan(g.viewBox.x + g.viewBox.w);
    expect(pt.y).toBeGreaterThan(g.viewBox.y);
    expect(pt.y).toBeLessThan(0);
  }
  return g;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NorthCompass orientation across view rotations', () => {
  it('points the North compass arrow in the same screen direction as plan north on colo floor plans at 0°, 90°, 180°, and 270°', () => {
    const lib = library();
    let base = newLayout('colo-rot', 'Hall 1');
    const row = newRow('r1', 'Row 1');
    base = updateColo(base, base.colos[0]!.id, (c) => ({
      ...c,
      rows: [row],
      sequence: [row.id],
    }));
    const dSouth = addDoor(base, undefined, base.colos[0]!.id);
    base = dSouth.layout;
    const dNorth = addDoor(base, undefined, base.colos[0]!.id);
    base = updateColo(dNorth.layout, base.colos[0]!.id, (c) => ({
      ...c,
      doors: c.doors.map((d) =>
        d.id === dNorth.id ? { ...d, name: 'NORTH DOOR', kind: 'exit', wall: 'north' } : d,
      ),
    }));

    const colo = base.colos[0]!;
    for (const viewRotation of [0, 90, 180, 270] as const) {
      const svgMarkup = renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={() => undefined}
          layout={{ ...base, viewRotation }}
          coloId={colo.id}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );
      const g = assertCompassMatchesPlanNorth(svgMarkup, viewRotation);

      const northWallMid = applyMat(g.planMat, colo.room.widthMm / 2, 0);
      const southWallMid = applyMat(g.planMat, colo.room.widthMm / 2, colo.room.depthMm);
      const southToNorth = normalizeVec(northWallMid.x - southWallMid.x, northWallMid.y - southWallMid.y);
      expect(g.arrowUnitVec).toEqual(southToNorth);

      if (viewRotation === 90) {
        expect(northWallMid.x).toBeGreaterThan(southWallMid.x);
        expect(g.arrowUnitVec).toEqual({ dx: 1, dy: 0 });
      }
      if (viewRotation === 270) {
        expect(northWallMid.x).toBeLessThan(southWallMid.x);
        expect(g.arrowUnitVec).toEqual({ dx: -1, dy: 0 });
      }
    }
  });

  it('points the North compass arrow toward northern colos on multi-colo DC overview plans at 0°, 90°, 180°, and 270°', () => {
    const lib = library();
    const campus: DcLayout = {
      ...newLayout('dc-rot', 'Campus Overview'),
      colos: [newColo('colo-1', 'C01', 0, 0), newColo('colo-2', 'C02-SOUTH', 0, 20_000)],
    };

    for (const viewRotation of [0, 90, 180, 270] as const) {
      const svgMarkup = renderToStaticMarkup(
        <DcCanvas
          lib={lib}
          designs={() => undefined}
          layout={{ ...campus, viewRotation }}
          editor={noopEditor}
          selectedColoIds={[]}
          onSelectColos={() => {}}
          onOpenColo={() => {}}
        />,
      );
      const g = assertCompassMatchesPlanNorth(svgMarkup, viewRotation);

      const c01Center = applyMat(g.planMat, 10_000, 8_000);
      const c02SouthCenter = applyMat(g.planMat, 10_000, 28_000);
      const southToNorthColo = normalizeVec(c01Center.x - c02SouthCenter.x, c01Center.y - c02SouthCenter.y);
      expect(g.arrowUnitVec).toEqual(southToNorthColo);

      if (viewRotation === 90) {
        expect(c01Center.x).toBeGreaterThan(c02SouthCenter.x);
        expect(g.arrowUnitVec).toEqual({ dx: 1, dy: 0 });
      }
      if (viewRotation === 270) {
        expect(c01Center.x).toBeLessThan(c02SouthCenter.x);
        expect(g.arrowUnitVec).toEqual({ dx: -1, dy: 0 });
      }
    }
  });

  it('rotates the North compass arrow in lockstep with the plan when clicking ⟳ 90° and ⟲ and exporting SVGs from LayoutModule', async () => {
    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:test-${exportedBlobs.length}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const campus: DcLayout = {
      ...newLayout('dc-export-rot', 'Campus Export'),
      colos: [newColo('colo-1', 'C01', 0, 0), newColo('colo-2', 'C02-SOUTH', 0, 20_000)],
    };

    const { container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: project({ name: 'Export Rotation Project', layouts: [campus] }),
        tab: 'layout',
        selected: { layout: campus.id },
      },
    );

    const clickByTitleOrText = (label: string) =>
      clickButton(container, (el) => el.getAttribute('title') === label || el.textContent.trim() === label, label);

    clickByTitleOrText('⟳ 90°');
    clickByTitleOrText('Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const dcSvg90 = await exportedBlobs[0]!.text();
    expect(dcSvg90).toContain('data-dc-plan=""');
    assertCompassMatchesPlanNorth(dcSvg90, 90);

    clickByTitleOrText('⟲');
    clickByTitleOrText('⟲');
    clickByTitleOrText('Export SVG');
    expect(exportedBlobs).toHaveLength(2);
    const dcSvg270 = await exportedBlobs[1]!.text();
    expect(dcSvg270).toContain('data-dc-plan=""');
    assertCompassMatchesPlanNorth(dcSvg270, 270);

    const c01Item = container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!;
    expect(c01Item).toBeDefined();
    click(c01Item);

    clickByTitleOrText('Export SVG');
    expect(exportedBlobs).toHaveLength(3);
    const coloSvg270 = await exportedBlobs[2]!.text();
    expect(coloSvg270).not.toContain('data-dc-plan=""');
    assertCompassMatchesPlanNorth(coloSvg270, 270);

    clickByTitleOrText('⟳ 90°');
    clickByTitleOrText('⟳ 90°');
    const zoomOutBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom out')[0]!;
    const zoomResetBtn = () => container.queryAll((el) => el.classList.contains('zoom-level'))[0]!;
    while (zoomResetBtn().textContent !== '25%') {
      click(zoomOutBtn);
    }
    clickByTitleOrText('Export SVG');
    expect(exportedBlobs).toHaveLength(4);
    const coloSvg90LowZoom = await exportedBlobs[3]!.text();
    expect(coloSvg90LowZoom).not.toContain('data-dc-plan=""');
    assertCompassMatchesPlanNorth(coloSvg90LowZoom, 90);
  });
});
