import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import type { DeviceDefinition, PortFace } from '../device/types';
import type { RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { endpointKey, placementConnectors } from '../design/cable-assign';
import { designIssues } from '../design/issues';
import type { CableEndpoint, CableRun, RackDesign } from '../design/types';
import { cableLinks } from '../../features/designer/cable-routes';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

function matchesEndpoint(target: CableEndpoint, candidate: CableEndpoint): boolean {
  return (
    target.placementId === candidate.placementId &&
    target.portRef === candidate.portRef &&
    (candidate.connector === undefined || target.connector === undefined || target.connector === candidate.connector)
  );
}

function assertObstacleFreeCablingLayout(layout: ReturnType<typeof computeCablingLayout>): void {
  const allLegs = layout.devices.flatMap((d) => d.legs);
  const leftSet = new Set(layout.leftSide);
  const rightSet = new Set(layout.rightSide);

  // Every connector key appears at most once across the entire layout.
  const legKeys = allLegs.map((l) => endpointKey(l.ep));
  expect(new Set(legKeys).size).toBe(legKeys.length);

  // Every device card fits horizontally and vertically inside `0..width` x `topY..height`.
  for (const d of layout.devices) {
    expect(d.x).toBeGreaterThanOrEqual(0);
    expect(d.x + d.w).toBeLessThanOrEqual(layout.width);
    expect(d.y).toBeGreaterThanOrEqual(layout.topY);
    expect(d.y + d.h).toBeLessThanOrEqual(layout.height);
  }

  const ownsCard = (d: (typeof layout.devices)[number], ep: CableEndpoint): boolean => {
    if (d.p.id !== ep.placementId) return false;
    return d.legs.some((l) => matchesEndpoint(l.ep, ep));
  };

  for (const line of layout.lines) {
    expect(line.points.length, line.key).toBeGreaterThanOrEqual(4);
    const [p0, p1] = line.points;
    expect(p1![0], `${line.key} initial stub x`).toBe(p0![0]);
    expect(p1![1], `${line.key} initial stub drops below connector`).toBeGreaterThan(p0![1]);

    const pn = line.points.at(-1)!;
    const pn1 = line.points.at(-2)!;
    expect(pn1[0], `${line.key} final stub x`).toBe(pn[0]);
    expect(pn1[1], `${line.key} final stub drops below connector`).toBeGreaterThan(pn[1]);

    for (let i = 0; i + 1 < line.points.length; i++) {
      const [x1, y1] = line.points[i]!;
      const [x2, y2] = line.points[i + 1]!;
      const [loX, hiX] = x1 < x2 ? [x1, x2] : [x2, x1];
      const [loY, hiY] = y1 < y2 ? [y1, y2] : [y2, y1];

      expect(loY, `${line.key} seg ${i} clears top headings`).toBeGreaterThanOrEqual(19);
      expect(hiY, `${line.key} seg ${i} clears bottom channel caption`).toBeLessThanOrEqual(layout.height - 14);
      expect(loX, `${line.key} seg ${i} inside left viewBox`).toBeGreaterThanOrEqual(0);
      expect(hiX, `${line.key} seg ${i} inside right viewBox`).toBeLessThanOrEqual(layout.width);

      const crossedLeg = allLegs.find(
        (l) =>
          !matchesEndpoint(l.ep, line.a) &&
          !matchesEndpoint(l.ep, line.b) &&
          hiX > l.x - 1 &&
          loX < l.x + l.w + 1 &&
          hiY > l.y - 1 &&
          loY < l.y + l.h + 1,
      );
      expect(crossedLeg && endpointKey(crossedLeg.ep), `${line.key} seg ${i} connector clearance`).toBeUndefined();

      const crossedCard = layout.devices.find((d) => {
        if (ownsCard(d, line.a) || ownsCard(d, line.b)) return false;
        const cardX0 = d.x + 2;
        const cardX1 = d.x + d.w;
        return hiX > cardX0 - 1 && loX < cardX1 + 1 && hiY > d.y - 1 && loY < d.y + d.h + 1;
      });
      expect(
        crossedCard && `${leftSet.has(crossedCard) ? 'left' : rightSet.has(crossedCard) ? 'right' : crossedCard.face}:${crossedCard.p.label}`,
        `${line.key} seg ${i} device card clearance`,
      ).toBeUndefined();
    }
  }
}

const acmeRearOobPanel: DeviceDefinition = {
  id: 'acme-rear-oob-panel',
  name: 'Acme Rear OOB Panel',
  category: 'sidepod-patch-panel',
  height: { units: 2, system: 'RU' },
  depthMm: 150,
  weightKg: 3,
  power: { typicalW: 0, maxW: 0 },
  breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
  defaultProfileId: 'default',
  ports: [
    {
      id: 'mpo',
      label: 'RJ45',
      role: 'data',
      formFactor: 'RJ45',
      count: 4,
      speedGbps: 0,
      lanes: 1,
      face: 'front',
      rows: 1,
      breakoutModes: [],
    },
  ],
};

const acmePassThroughPanel: DeviceDefinition = {
  id: 'acme-passthrough-panel',
  name: 'Acme Pass-Through Panel',
  category: 'sidepod-patch-panel',
  height: { units: 2, system: 'RU' },
  depthMm: 150,
  weightKg: 3,
  power: { typicalW: 0, maxW: 0 },
  breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
  defaultProfileId: 'default',
  ports: [
    {
      id: 'mpo',
      label: 'MPO',
      role: 'data',
      formFactor: 'MPO-12',
      count: 4,
      speedGbps: 0,
      lanes: 12,
      face: 'front',
      rows: 1,
      breakoutModes: [],
      cableGender: 'female',
      passThrough: {
        rearId: 'mpo-r',
        rearLabel: 'MPO (rear)',
        rearCableGender: 'female',
      },
    },
  ],
};

function buildSingleFaceSideRack(): RackTemplate {
  const base = SHIPPED_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
  return {
    ...structuredClone(base),
    id: 'network-48ru-single-face-sides',
    name: 'Network Rack 48RU (Single-Face Side Elements)',
    sideElements: base.sideElements.map((el) => {
      if (el.id === 'pdu-bay-l') return { ...el, faces: 'front' };
      if (el.id === 'sidepod-l') return { ...el, faces: 'rear' };
      if (el.id === 'sidepod-r') return { ...el, faces: 'front' };
      return el;
    }),
  };
}

describe('Rack Designer Cabling view single-face side-element (`Front only` / `Rear only`) layout and routing', () => {
  it('places Front-only 0U strips and pass-through sidepods on FRONT and Rear-only sidepods on REAR without phantom cards or cross-face detours', () => {
    const rack = buildSingleFaceSideRack();
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, acmeRearOobPanel, acmePassThroughPanel],
      racks: [rack],
    });

    const design: RackDesign = {
      ...newDesign('single-face-sides', 'Single-Face Side Elements', rack.id, 'SFSE'),
      placements: [
        newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('spp1', acmeRearOobPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', acmePassThroughPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 47, face: 'front' }),
        newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 45, face: 'rear' }),
      ],
      cables: [
        {
          id: 'c-pwr-front',
          mediaId: 'power-c13-c14',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }],
          to: [{ placementId: 'srv2', portRef: 'psu/1' }],
        },
        {
          id: 'c-oob-rear',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'spp1', portRef: 'mpo/1' }],
          to: [{ placementId: 'srv2', portRef: 'lom/1' }],
        },
        {
          id: 'c-mpo-front',
          mediaId: 'mpo12-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'spp2', portRef: 'mpo-r/1', connector: 1 }],
          to: [{ placementId: 'srv1', portRef: 'qsfp28/1', connector: 1 }],
        },
      ],
    };

    expect(designIssues(lib, design).count).toBe(0);

    // `placementConnectors` exposes all ports on each single-face side element's configured face and none on the absent face.
    expect(placementConnectors(lib, design, design.placements[0]!, 'front')).toHaveLength(24);
    expect(placementConnectors(lib, design, design.placements[0]!, 'rear')).toEqual([]);
    expect(placementConnectors(lib, design, design.placements[1]!, 'front')).toEqual([]);
    expect(placementConnectors(lib, design, design.placements[1]!, 'rear')).toHaveLength(4);
    expect(placementConnectors(lib, design, design.placements[2]!, 'front').map((e) => e.portRef)).toEqual([
      'mpo/1', 'mpo/2', 'mpo/3', 'mpo/4',
      'mpo-r/1', 'mpo-r/2', 'mpo-r/3', 'mpo-r/4',
    ]);
    expect(placementConnectors(lib, design, design.placements[2]!, 'rear')).toEqual([]);

    // Elevation `cableLinks` agrees that `c-pwr-front` and `c-mpo-front` are strictly front-only and `c-oob-rear` is strictly rear-only.
    const elevFacesByRun = new Map(cableLinks(lib, design).map((l) => [l.runs[0]!.id, l.faces]));
    expect(elevFacesByRun.get('c-pwr-front')).toEqual(['front']);
    expect(elevFacesByRun.get('c-oob-rear')).toEqual(['rear']);
    expect(elevFacesByRun.get('c-mpo-front')).toEqual(['front']);

    // 1. Two-face Cabling view (`Views 2/2`):
    const bothLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    assertObstacleFreeCablingLayout(bothLayout);
    expect(bothLayout.frontLeftSide.map((d) => [d.p.label, d.face])).toEqual([['PDU1', 'front']]);
    expect(bothLayout.rearLeftSide).toEqual([]);
    expect(bothLayout.devices.filter((d) => d.p.label === 'PDU1').map((d) => d.face)).toEqual(['front']);
    expect(bothLayout.devices.filter((d) => d.p.label === 'SPP1').map((d) => d.face)).toEqual(['rear']);
    expect(bothLayout.devices.filter((d) => d.p.label === 'SPP2').map((d) => d.face)).toEqual(['front']);

    const spp1Rear = bothLayout.devices.find((d) => d.p.label === 'SPP1')!;
    expect(spp1Rear.legs).toHaveLength(4);
    expect(spp1Rear.x).toBeGreaterThanOrEqual(bothLayout.rearX);

    const spp2Front = bothLayout.devices.find((d) => d.p.label === 'SPP2')!;
    expect(spp2Front.legs.map((l) => l.ep.portRef)).toEqual([
      'mpo/1', 'mpo/2', 'mpo/3', 'mpo/4',
      'mpo-r/1', 'mpo-r/2', 'mpo-r/3', 'mpo-r/4',
    ]);
    expect(spp2Front.x + spp2Front.w).toBeLessThanOrEqual(bothLayout.channels.front.right);

    // Zero cables cross the front-to-rear top cross-over band: every run stays inside its own face's channels.
    expect(bothLayout.topY).toBe(22);
    expect(bothLayout.lines).toHaveLength(3);
    for (const ln of bothLayout.lines) {
      expect(ln.points.every(([, py]) => py > bothLayout.topY), ln.key).toBe(true);
      if (ln.runId === 'c-oob-rear') {
        expect(ln.points.every(([px]) => px >= bothLayout.channels.rear.left), ln.key).toBe(true);
      } else {
        expect(ln.points.every(([px]) => px <= bothLayout.channels.front.right + bothLayout.channels.front.width), ln.key).toBe(true);
      }
    }

    const bothMarkup = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(bothMarkup).not.toContain('no rear ports');
    expect(bothMarkup).not.toContain('no front ports');
    expect((bothMarkup.match(/<polyline\b/g) ?? [])).toHaveLength(3);

    // 2. Front-only Cabling view (`Views 1/2`, `Front`):
    const frontLayout = computeCablingLayout(lib, design, ['front']);
    assertObstacleFreeCablingLayout(frontLayout);
    expect(frontLayout.devices.map((d) => d.p.label)).toEqual(['PDU1', 'SRV1', 'SPP2', 'SRV2']);
    expect(frontLayout.lines.map((l) => l.runId).sort()).toEqual(['c-mpo-front', 'c-pwr-front']);

    const frontMarkup = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} faces={['front']} onSelectCable={() => {}} />,
    );
    expect(frontMarkup).toContain('>PDU1<');
    expect(frontMarkup).toContain('>SPP2<');
    expect(frontMarkup).not.toContain('>SPP1<');
    expect((frontMarkup.match(/<polyline\b/g) ?? [])).toHaveLength(2);

    // 3. Rear-only Cabling view (`Views 1/2`, `Rear`):
    const rearLayout = computeCablingLayout(lib, design, ['rear']);
    assertObstacleFreeCablingLayout(rearLayout);
    expect(rearLayout.devices.map((d) => d.p.label).sort()).toEqual(['SPP1', 'SRV1', 'SRV2']);
    const rearSpp1 = rearLayout.devices.find((d) => d.p.label === 'SPP1')!;
    const rearSrv1 = rearLayout.devices.find((d) => d.p.label === 'SRV1')!;
    expect(rearSpp1.x + rearSpp1.w).toBeLessThan(rearSrv1.x);
    expect(rearLayout.lines.map((l) => l.runId)).toEqual(['c-oob-rear']);

    const rearMarkup = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} faces={['rear']} onSelectCable={() => {}} />,
    );
    expect(rearMarkup).toContain('>SPP1<');
    expect(rearMarkup).not.toContain('>PDU1<');
    expect(rearMarkup).not.toContain('>SPP2<');
    expect((rearMarkup.match(/<polyline\b/g) ?? [])).toHaveLength(1);
  });

  it('handles simultaneous front/rear 0U strips, both-face 0U pass-through strips, opposite-channel front detours, same-side opposite-face RU holders, and empty single-face states', () => {
    const zeroUPassThroughPatch: DeviceDefinition = {
      id: 'zero-u-pt-patch',
      name: '0U Pass-Through Fiber Strip',
      category: 'patch-panel',
      height: { units: 0, system: 'RU' },
      depthMm: 80,
      weightKg: 1.5,
      power: { typicalW: 0, maxW: 0 },
      breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
      defaultProfileId: 'default',
      ports: [
        {
          id: 'mpo',
          label: 'MPO',
          role: 'data',
          formFactor: 'MPO-12',
          count: 4,
          speedGbps: 0,
          lanes: 12,
          face: 'front',
          rows: 1,
          breakoutModes: [],
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO Rear', rearCableGender: 'female' },
        },
      ],
    };

    const oneRuPatchPanel: DeviceDefinition = {
      ...acmeRearOobPanel,
      id: 'holder-1ru-rj45',
      name: '1RU Holder Patch Panel',
      category: 'patch-panel',
      height: { units: 1, system: 'RU' },
    };

    const host = { depthMm: 1200, units: 48 };
    const multiBayRack: RackTemplate = {
      ...structuredClone(SHIPPED_CATALOG.racks.find((r) => r.id === 'power-rack-48ru')!),
      id: 'custom-multi-bay-48ru',
      name: 'Custom Multi-Bay 48RU',
      kind: 'network',
      sideElements: [
        // Left side: front-only 1RU patch-panel holder + rear-only 2RU sidepod + both-face 0U sidepod
        newSideElement('holder-front-l', 'patch-panel-holder', 'left', host),
        { ...newSideElement('sidepod-rear-l', 'sidepod', 'left', host), faces: 'rear' },
        newSideElement('sidepod-both-l', 'sidepod', 'left', host),
        // Right side: front-only PDU bay + rear-only PDU bay
        { ...newSideElement('pdu-front-r', 'pdu-bay', 'right', host), faces: 'front' },
        newSideElement('pdu-rear-r', 'pdu-bay', 'right', host),
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const lib = new Library(SHIPPED_CATALOG, {
        ...emptyProjectWithTestDevices(),
        devices: [...CATALOG_DEVICE_FIXTURES, acmeRearOobPanel, zeroUPassThroughPatch, oneRuPatchPanel],
        racks: [multiBayRack],
      });

      const design: RackDesign = {
        ...newDesign('multi-bay', 'Multi-Bay Rack', multiBayRack.id, 'MBR'),
        placements: [
          newPlacement('pp-fl', oneRuPatchPanel.id, 'PP1', { kind: 'side', elementId: 'holder-front-l', slot: 1 }),
          newPlacement('spp-rl', acmeRearOobPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-rear-l', slot: 1 }),
          newPlacement('pt0', zeroUPassThroughPatch.id, 'PT0', { kind: 'side', elementId: 'sidepod-both-l', slot: 1 }),
          newPlacement('pdu-fr', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-front-r', slot: 1 }),
          newPlacement('pdu-rr', 'pdu-vertical-1ph-9kw', 'PDU2', { kind: 'side', elementId: 'pdu-rear-r', slot: 1 }),
          newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 47, face: 'front' }),
          newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 1, face: 'rear' }),
        ],
        cables: [
          // Opposite-channel 0U strip on FRONT (`pdu-fr` on `frontRightSide` routed `left` to `srv2 psu/1` on `FRONT`)
          {
            id: 'front-opp-pdu',
            mediaId: 'power-c13-c14',
            route: 'left',
            quantity: 1,
            from: [{ placementId: 'pdu-fr', portRef: 'bank-a-c13/1' }],
            to: [{ placementId: 'srv2', portRef: 'psu/1' }],
          } satisfies CableRun,
          // Cross-face 0U strip (`pdu-fr` on `FRONT` -> `srv1 psu/1` on `REAR`)
          {
            id: 'cross-face-pdu',
            mediaId: 'power-c13-c14',
            route: 'right',
            quantity: 1,
            from: [{ placementId: 'pdu-fr', portRef: 'bank-a-c13/2' }],
            to: [{ placementId: 'srv1', portRef: 'psu/1' }],
          } satisfies CableRun,
          // 0U `both`-face pass-through strip: `mpo/1` on `FRONT` and `mpo-r/1` on `REAR`
          {
            id: 'pt0-front',
            mediaId: 'mpo12-smf',
            route: 'left',
            quantity: 1,
            from: [{ placementId: 'pt0', portRef: 'mpo/1', connector: 1 }],
            to: [{ placementId: 'srv1', portRef: 'qsfp28/1', connector: 1 }],
          } satisfies CableRun,
          {
            id: 'pt0-rear',
            mediaId: 'mpo12-smf',
            route: 'left',
            quantity: 1,
            from: [{ placementId: 'pt0', portRef: 'mpo-r/1', connector: 1 }],
            to: [{ placementId: 'srv2', portRef: 'qsfp28/1', connector: 1 }],
          } satisfies CableRun,
        ],
      };

      expect(designIssues(lib, design).count).toBe(0);

      for (const faces of [['front', 'rear'], ['front'], ['rear']] as readonly (readonly PortFace[])[]) {
        const layout = computeCablingLayout(lib, design, faces);
        assertObstacleFreeCablingLayout(layout);
      }

      const both = computeCablingLayout(lib, design, ['front', 'rear']);
      // `PT0` (`both`-face 0U pass-through strip) splits `mpo` onto `frontLeftSide` and `mpo-r` onto `rearLeftSide`.
      expect(both.frontLeftSide.map((d) => [d.p.label, d.legs.map((l) => l.ep.portRef)])).toEqual([
        ['PT0', ['mpo/1', 'mpo/2', 'mpo/3', 'mpo/4']],
      ]);
      expect(both.rearLeftSide.map((d) => [d.p.label, d.legs.map((l) => l.ep.portRef)])).toEqual([
        ['PT0', ['mpo-r/1', 'mpo-r/2', 'mpo-r/3', 'mpo-r/4']],
      ]);
      expect(both.frontRightSide.map((d) => d.p.label)).toEqual(['PDU1']);
      expect(both.rearRightSide.map((d) => d.p.label)).toEqual(['PDU2']);

      // Same-side opposite-face RU sidepods (`PP1` front-only at RU 48, `SPP1` rear-only at RU 47-48) both start at `both.topY` without pushing each other down.
      const pp1 = both.devices.find((d) => d.p.label === 'PP1')!;
      const spp1 = both.devices.find((d) => d.p.label === 'SPP1')!;
      expect(pp1.face).toBe('front');
      expect(spp1.face).toBe('rear');
      expect(pp1.y).toBe(both.topY);
      expect(spp1.y).toBe(both.topY);

      const html = renderToStaticMarkup(
        <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
      );
      expect((html.match(/>LEFT</g) ?? [])).toHaveLength(2);
      expect((html.match(/>RIGHT</g) ?? [])).toHaveLength(2);
      expect(errSpy).not.toHaveBeenCalled();

      // Single-face empty-face state: a design with ONLY front-only side devices reports `No devices on the rear face.` when `faces = ['rear']`.
      const frontOnlyDesign: RackDesign = {
        ...newDesign('front-only-rack', 'Front Only Rack', multiBayRack.id, 'FOR'),
        placements: [
          newPlacement('pdu-fr', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-front-r', slot: 1 }),
        ],
      };
      const emptyRearHtml = renderToStaticMarkup(
        <CablingView lib={lib} design={frontOnlyDesign} editor={noopEditor} faces={['rear']} onSelectCable={() => {}} />,
      );
      expect(emptyRearHtml).toContain('No devices on the rear face.');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('keeps single-face side devices and cables visible and interactive across Views toggles in DesignerModule', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/designer/designer-module'),
    ]);

    const prevApp = useAppStore.getState();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(container as unknown as Element);

    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      errSpy.mockRestore();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    const rack = buildSingleFaceSideRack();
    const design: RackDesign = {
      ...newDesign('single-face-ui', 'Single-Face Side Elements', rack.id, 'SFSE'),
      placements: [
        newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('spp1', acmeRearOobPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', acmePassThroughPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 47, face: 'front' }),
        newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 45, face: 'rear' }),
      ],
    };

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, acmeRearOobPanel, acmePassThroughPanel],
      racks: [rack],
      rackDesigns: [design],
    });
    useAppStore.getState().select('designer', design.id);
    useAppStore.getState().setTab('designer');

    act(() => {
      root.render(<DesignerModule />);
    });

    // Switch from `Elevation` to `Cabling`
    act(() => {
      container
        .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling')[0]!
        .click();
    });

    const clickLeg = (key: string) => {
      const rect = container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0];
      expect(rect, `Expected connector rect ${key}`).toBeDefined();
      act(() => {
        rect!.dispatch('pointerdown', { bubbles: true, button: 0 });
        doc.defaultView.dispatch('pointerup', { bubbles: true });
      });
    };

    const assignRun = (keyA: string, keyB: string, routeVal: 'left' | 'right') => {
      const routeSel = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null && el.options.some((o) => o.value === 'left'),
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(routeSel, routeVal);
        routeSel.dispatch('change', { bubbles: true });
      });
      clickLeg(keyA);
      clickLeg(keyB);
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 1 cable')[0]!.click();
      });
    };

    // Wire all 3 single-face cables directly in Cabling view:
    assignRun('pdu1|bank-a-c13/1|', 'srv2|psu/1|', 'left');
    assignRun('spp1|mpo/1|', 'srv2|lom/1|', 'left');
    assignRun('spp2|mpo-r/1|1', 'srv1|qsfp28/1|1', 'right');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'Escape', bubbles: true });
    });

    const basePolylines = () =>
      container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));
    expect(basePolylines()).toHaveLength(3);

    const toggleViewFace = (faceLabel: 'Front' | 'Rear') => {
      const viewsBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Views '),
      )[0]!;
      act(() => {
        viewsBtn.click();
      });
      const menu = container.querySelector('.dropdown-menu')!;
      const lbl = menu.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === faceLabel)[0]!;
      act(() => {
        lbl.querySelector('input')!.click();
      });
      act(() => {
        viewsBtn.click();
      });
    };

    // Uncheck `Rear` -> `Views 1/2 ▾` (`Front` only): `PDU1` and `SPP2` (`mpo` + `mpo-r`) stay mounted with 2 polylines!
    toggleViewFace('Rear');
    expect(basePolylines()).toHaveLength(2);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'pdu1|bank-a-c13/1|')).toHaveLength(1);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp2|mpo-r/1|1')).toHaveLength(1);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp1|mpo/1|')).toHaveLength(0);

    // Check `Rear`, uncheck `Front` -> `Views 1/2 ▾` (`Rear` only): `SPP1` stays mounted with 1 polyline!
    toggleViewFace('Rear');
    toggleViewFace('Front');
    expect(basePolylines()).toHaveLength(1);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp1|mpo/1|')).toHaveLength(1);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'pdu1|bank-a-c13/1|')).toHaveLength(0);
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp2|mpo-r/1|1')).toHaveLength(0);

    expect(errSpy).not.toHaveBeenCalled();
  });
});
