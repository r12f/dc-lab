import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { type Project } from '../project/types';
import type { DeviceDefinition, PortFace } from '../device/types';
import type { RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { expandPlacements, newPlacement } from '../design/placement';
import { planCable, placementConnectors } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addAisleAfter, addRowAfter, addTrayOver } from '../layout/insert';
import { assignTiles, displayRackLabel } from '../layout/assign';
import { crossRackLayout } from '../layout/cross-cables';
import { bypassPassThrough, rackPortLayout, traceDrawing } from '../layout/topo-trace';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { TracePanel } from '../../features/layout/trace-panel';
import { useTraces } from '../../state/traces';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  useTraces.setState({ traces: [], openId: undefined });
  restoreFakeDomGlobals();
});

const acmeFiberHousing: DeviceDefinition = {
  id: 'acme-4p-fiber-housing',
  name: 'Acme 4-Port Fiber Housing',
  category: 'patch-panel',
  height: { units: 1, system: 'RU' },
  depthMm: 300,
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

const acmeSidepodPanel: DeviceDefinition = {
  ...acmeFiberHousing,
  id: 'acme-sidepod-passthrough-panel',
  name: 'Acme Sidepod Pass-Through Panel',
  category: 'sidepod-patch-panel',
};

function buildSplitFaceRack(): RackTemplate {
  const base = SHIPPED_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
  return {
    ...structuredClone(base),
    id: 'network-48ru-split-face-sidepods',
    name: 'Network Rack 48RU (w/ Sidepods) (copy)',
    sideElements: base.sideElements.map((el) => {
      if (el.id === 'sidepod-l') return { ...el, faces: 'front' };
      if (el.id === 'sidepod-r') return { ...el, faces: 'rear' };
      return el;
    }),
  };
}

function extractDeviceFaceSummary(sideEl: FakeElement): Record<string, { face: string; groups: { label: string; cells: string[] }[] }[]> {
  const out: Record<string, { face: string; groups: { label: string; cells: string[] }[] }[]> = {};
  for (const devEl of sideEl.queryAll((el) => el.classList.contains('cross-device'))) {
    const rawName = devEl.queryAll((el) => el.classList.contains('cross-device-name'))[0]?.textContent.trim() ?? '';
    const devLabel = rawName.replace(/^[☐☑]\s*/, '');
    const faces = devEl.queryAll((el) => el.classList.contains('cross-face')).map((faceEl) => {
      const faceName = faceEl.queryAll((el) => el.classList.contains('cross-face-name'))[0]?.textContent.trim() ?? '';
      const groups = faceEl.queryAll((el) => el.classList.contains('cross-group')).map((grpEl) => {
        const grpLabel = grpEl.childNodes.find((n): n is FakeElement => n instanceof FakeElement && n.classList.contains('muted'))?.textContent.trim() ?? '';
        const cells = grpEl
          .queryAll((el) => el.classList.contains('cross-cell'))
          .map((cell) => {
            const col = Number(cell.style.gridColumn ?? 1);
            const row = Number(cell.style.gridRow ?? 1);
            const text = cell.queryAll((el) => el.classList.contains('cross-port')).map((p) => p.textContent.trim()).join('/');
            return { col, row, text };
          })
          .sort((a, b) => a.row - b.row || a.col - b.col)
          .map((c) => c.text);
        return { label: grpLabel, cells };
      });
      return { face: faceName, groups };
    });
    out[devLabel] = faces;
  }
  return out;
}

describe('DC Layout Cross-rack cabling (`layout.right.cabling-panel`) and Topo tracing (`layout.right.trace-panel`) physical rack faces', () => {
  it('groups rear-mounted rail devices and single-face side-element devices under their physical rack faces matching Rack Designer Cabling view', () => {
    const splitRack = buildSplitFaceRack();
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, acmeFiberHousing, acmeSidepodPanel],
      racks: [splitRack],
    });

    let sfr: RackDesign = {
      ...newDesign('sfr', 'Acme Split-Face Rack', splitRack.id, 'SFR'),
      placements: [
        newPlacement('spp1', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pp1', acmeFiberHousing.id, 'PP1', { kind: 'rack', position: 48, face: 'rear' }),
      ],
    };
    sfr = {
      ...sfr,
      crossRack: toggleCrossRack(
        sfr,
        [
          { placementId: 'spp1', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pp1', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo-r/1', connector: 1 },
        ],
        lib,
      ).crossRack,
    };

    expect(designIssues(lib, sfr).placements.size).toBe(0);
    expect(designIssues(lib, sfr).cables.size).toBe(0);

    // 1. Rack Designer `computeCablingLayout` ground truth:
    const cabling = computeCablingLayout(lib, sfr, ['front', 'rear']);
    const cablingByFace = (face: PortFace) =>
      cabling.devices
        .filter((d) => d.face === face)
        .map((d) => [d.p.label, [...new Set(d.legs.map((l) => l.ep.portRef.split('/')[0]!))]] as const);
    expect(cablingByFace('front')).toEqual([
      ['PP1', ['mpo-r']],
      ['SPP1', ['mpo', 'mpo-r']],
    ]);
    expect(cablingByFace('rear')).toEqual([
      ['PP1', ['mpo']],
      ['SPP2', ['mpo', 'mpo-r']],
    ]);

    // 2. Domain `crossRackLayout` and `rackPortLayout` match physical rack faces for `PP1`, `SPP1`, and `SPP2`:
    const crossDevs = crossRackLayout(lib, sfr);
    expect(crossDevs.map((d) => [d.placement.label, d.faces.map((f) => [f.face, f.groups.map((g) => g.group.id)])])).toEqual([
      ['PP1', [['front', ['mpo-r']], ['rear', ['mpo']]]],
      ['SPP1', [['front', ['mpo', 'mpo-r']]]],
      ['SPP2', [['rear', ['mpo', 'mpo-r']]]],
    ]);

    const traceDevs = rackPortLayout(lib, sfr);
    expect(traceDevs.map((d) => [d.placement.label, d.faces.map((f) => [f.face, f.groups.map((g) => g.id)])])).toEqual([
      ['PP1', [['front', ['mpo-r']], ['rear', ['mpo']]]],
      ['SPP1', [['front', ['mpo', 'mpo-r']]]],
      ['SPP2', [['rear', ['mpo', 'mpo-r']]]],
    ]);

    // Every placement's per-face port set in `rackPortLayout` matches `placementConnectors(lib, sfr, p, face)`.
    for (const p of expandPlacements(lib, sfr)) {
      const td = traceDevs.find((d) => d.placement.id === p.id)!;
      for (const face of ['front', 'rear'] as const) {
        const fromTraceLayout = (td.faces.find((f) => f.face === face)?.groups ?? []).flatMap((g) =>
          Array.from({ length: g.count }, (_, i) => `${g.id}/${i + 1}`),
        );
        const fromConnectors = placementConnectors(lib, sfr, p, face).map((e) => e.portRef);
        expect(fromTraceLayout, `${p.label} ${face}`).toEqual(fromConnectors);
      }
    }

    // 3. `CrossCablingPanel` and `TracePanel` DOM rendering (mirrored faceplate cell order + explicit `front`/`rear` `.cross-face-name`):
    const rowAdded = addRowAfter(newLayout('dc-sfr', 'Split-Face Hall'));
    const dcLayout = assignTiles(
      lib,
      (id) => (id === sfr.id ? sfr : undefined),
      rowAdded.layout,
      [{ rowId: rowAdded.id!, tile: 0 }],
      sfr.id,
    ).layout;
    const rackId = dcLayout.assignments[0]!.id;

    const crossHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => (id === sfr.id ? sfr : undefined)}
        layout={dcLayout}
        sides={{ a: rackId }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossHtml).toContain('<div class="muted cross-face-name">front</div>');
    expect(crossHtml).toContain('<div class="muted cross-face-name">rear</div>');

    // When rear-mounted `PP1` has only `mpo-r/1` marked cross-rack (1 face only),
    // `.cross-face-name` still explicitly labels it `front` (`FRONT`), never hiding the rack face.
    const oneFaceMarked: RackDesign = {
      ...sfr,
      crossRack: [{ placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 }],
    };
    const oneFaceHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => (id === oneFaceMarked.id ? oneFaceMarked : undefined)}
        layout={{ ...dcLayout, assignments: [{ ...dcLayout.assignments[0]!, designId: oneFaceMarked.id }] }}
        sides={{ a: rackId }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(oneFaceHtml).toContain('<div class="cross-device-name">PP1</div><div class="cross-face"><div class="muted cross-face-name">front</div>');
    expect(oneFaceHtml).not.toContain('<div class="muted cross-face-name">rear</div>');

    const traceHtml = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={(id) => (id === sfr.id ? sfr : undefined)}
        layout={dcLayout}
        sides={{ a: { assignmentId: rackId } }}
        onSides={() => {}}
      />,
    );
    expect(traceHtml).toContain('PP1</button><div class="cross-face"><div class="muted cross-face-name">front</div><div class="cross-face-groups"><div class="cross-group"><div class="muted">MPO (rear)</div>');
    expect(traceHtml).toContain('SPP1</button><div class="cross-face"><div class="muted cross-face-name">front</div>');
    expect(traceHtml).toContain('SPP2</button><div class="cross-face"><div class="muted cross-face-name">rear</div>');
  });

  it('handles rear-mounted repeatable servers, 0U PDUs in Front-only / Rear-only bays, dual-face sidepods, and multi-row pass-through housings', () => {
    const base = SHIPPED_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const holderFront = {
      ...newSideElement('holder-l', 'patch-panel-holder', 'left', { depthMm: 1200, units: 48 }),
      faces: 'front' as const,
    };
    const customRack: RackTemplate = {
      ...structuredClone(base),
      id: 'rack-mixed-orientations',
      name: 'Rack Mixed Orientations',
      kind: 'server',
      sideElements: [
        ...base.sideElements.map((el) => {
          if (el.id === 'pdu-bay-l') return { ...el, faces: 'front' as const };
          if (el.id === 'pdu-bay-r') return { ...el, faces: 'rear' as const };
          // Keep `sidepod-r` as `both` (`Front + rear`)
          return el;
        }),
        holderFront,
      ],
    };

    const repeatableSrv: DeviceDefinition = {
      ...CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'server-2u-2s')!,
      id: 'acme-repeatable-server-2u',
      name: 'Acme Repeatable 2U Server',
      repeatable: true,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, acmeSidepodPanel, repeatableSrv],
      racks: [customRack],
    });

    let design: RackDesign = {
      ...newDesign('d-mixed', 'Mixed Orientation Rack', customRack.id, 'MOR'),
      placements: [
        // Rear-mounted repeatable 2U server (`repeat: 2` -> `SRV1` at RU 1-2, `SRV2` at RU 3-4):
        // catalog `qsfp28`, `bmc`, `lom` (`front`) sit on rack `rear`; catalog `psu` (`rear`) sits on rack `front`.
        {
          ...newPlacement('srv', repeatableSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'rear' }),
          repeat: 2,
        },
        // Rear-mounted 2-row 288x MMC-16 housing at RU 45-46:
        // catalog `rt1..rt8` (row 0, mirrored) + `rb1..rb8` (row 1, mirrored) sit on rack `front`; `ft*`/`fb*` on rack `rear`.
        newPlacement('fh-rail', 'fiber-housing-2ru-288xmmc16', 'FH1', { kind: 'rack', position: 45, face: 'rear' }),
        // Front-only `Patch panel holder` holding a 2-row 288x MMC-16 housing:
        // ALL 32 groups (`ft1..ft8, fb1..fb8, rt8..rt1, rb8..rb1`) sit on rack `front`, none on `rear`.
        newPlacement('fh-holder', 'fiber-housing-2ru-288xmmc16', 'FH2', { kind: 'side', elementId: 'holder-l', slot: 1 }),
        // `Front + rear` (`both`) sidepod holding `SPP3`: `mpo` on `front`, `mpo-r` on `rear`.
        newPlacement('spp3', acmeSidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        // `Front only` 0U PDU (`PDU1`) and `Rear only` 0U PDU (`PDU2`):
        newPlacement('pdu-f', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', 'pdu-vertical-1ph-9kw', 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      ],
    };

    design = {
      ...design,
      crossRack: toggleCrossRack(
        design,
        [
          { placementId: 'srv', portRef: 'psu/1' },
          { placementId: 'srv@2', portRef: 'qsfp28/1', connector: 1 },
          { placementId: 'fh-rail', portRef: 'rt1/1', connector: 1 },
          { placementId: 'fh-holder', portRef: 'rb1/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pdu-f', portRef: 'bank-a-c13/1' },
          { placementId: 'pdu-r', portRef: 'bank-a-c13/1' },
        ],
        lib,
      ).crossRack,
    };

    expect(designIssues(lib, design).count).toBe(0);

    const traceByLabel = new Map(rackPortLayout(lib, design).map((d) => [d.placement.label, d.faces]));
    // Rear-mounted repeatable servers `SRV1` and `SRV2` flip front/rear:
    for (const label of ['SRV1', 'SRV2']) {
      const faces = traceByLabel.get(label)!;
      expect(faces.find((f) => f.face === 'front')!.groups.map((g) => g.id)).toEqual(['psu']);
      expect(faces.find((f) => f.face === 'rear')!.groups.map((g) => g.id)).toEqual(['qsfp28', 'bmc', 'lom']);
    }

    // Rear-mounted 2-row `FH1`: `front` has `rt8..rt1` then `rb8..rb1`; `rear` has `ft1..ft8` then `fb1..fb8`.
    const fh1Faces = traceByLabel.get('FH1')!;
    expect(fh1Faces.find((f) => f.face === 'front')!.groups.map((g) => g.id)).toEqual([
      'rt8', 'rt7', 'rt6', 'rt5', 'rt4', 'rt3', 'rt2', 'rt1',
      'rb8', 'rb7', 'rb6', 'rb5', 'rb4', 'rb3', 'rb2', 'rb1',
    ]);
    expect(fh1Faces.find((f) => f.face === 'rear')!.groups.map((g) => g.id)).toEqual([
      'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7', 'ft8',
      'fb1', 'fb2', 'fb3', 'fb4', 'fb5', 'fb6', 'fb7', 'fb8',
    ]);

    // `FH2` in `Front only` `Patch panel holder`: all 32 groups on `front`, absent on `rear`.
    const fh2Faces = traceByLabel.get('FH2')!;
    expect(fh2Faces.map((f) => f.face)).toEqual(['front']);
    expect(fh2Faces[0]!.groups).toHaveLength(32);
    expect(fh2Faces[0]!.groups.slice(0, 16).map((g) => g.id)).toEqual([
      'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7', 'ft8',
      'fb1', 'fb2', 'fb3', 'fb4', 'fb5', 'fb6', 'fb7', 'fb8',
    ]);
    expect(fh2Faces[0]!.groups.slice(16).map((g) => g.id)).toEqual([
      'rt8', 'rt7', 'rt6', 'rt5', 'rt4', 'rt3', 'rt2', 'rt1',
      'rb8', 'rb7', 'rb6', 'rb5', 'rb4', 'rb3', 'rb2', 'rb1',
    ]);

    // `SPP3` in `Front + rear` sidepod keeps `mpo` on `front` and `mpo-r` on `rear`.
    expect(traceByLabel.get('SPP3')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([
      ['front', ['mpo']],
      ['rear', ['mpo-r']],
    ]);

    // `PDU1` (`Front only` bay) is on `front`; `PDU2` (`Rear only` bay) is on `rear`.
    expect(traceByLabel.get('PDU1')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([
      ['front', ['bank-a-c13', 'bank-b-c13']],
    ]);
    expect(traceByLabel.get('PDU2')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([
      ['rear', ['bank-a-c13', 'bank-b-c13']],
    ]);

    // `crossRackLayout` places each marked cross-rack connector on its true physical rack face:
    const crossByLabel = new Map(crossRackLayout(lib, design).map((d) => [d.placement.label, d.faces]));
    expect(crossByLabel.get('SRV1')!.map((f) => f.face)).toEqual(['front']); // `psu/1` on rear-mounted SRV1 -> rack front
    expect(crossByLabel.get('SRV2')!.map((f) => f.face)).toEqual(['rear']); // `qsfp28/1` on rear-mounted SRV2 -> rack rear
    expect(crossByLabel.get('FH1')!.map((f) => f.face)).toEqual(['front']); // `rt1/1` on rear-mounted FH1 -> rack front
    expect(crossByLabel.get('FH2')!.map((f) => f.face)).toEqual(['front']); // `rb1/1` in Front-only holder -> rack front
    expect(crossByLabel.get('SPP3')!.map((f) => f.face)).toEqual(['front', 'rear']);
    expect(crossByLabel.get('PDU1')!.map((f) => f.face)).toEqual(['front']);
    expect(crossByLabel.get('PDU2')!.map((f) => f.face)).toEqual(['rear']);
  });

  it('wires cross-rack trunks and traces end-to-end paths interactively in LayoutModule across rear-mounted and single-face sidepod panels', async () => {
    const splitRack = buildSplitFaceRack();
    const baseProject = emptyProjectWithTestDevices();
    const lib = new Library(SHIPPED_CATALOG, {
      ...baseProject,
      devices: [...CATALOG_DEVICE_FIXTURES, acmeFiberHousing, acmeSidepodPanel],
      racks: [splitRack],
    });

    // Build `SFR` with an in-rack switch `SW1` (rear-mounted at RU 42 so its `osfp` ports face `REAR` and `mgmt`/`psu` face `FRONT`):
    // - In-rack cable 1 (`REAR`): `SW1 osfp/1` (`DR4`) -> `PP1 mpo/1` (`REAR` of rear-mounted `PP1`), leaving `PP1 mpo-r/1` on `FRONT` cross-rack.
    // - In-rack cable 2 (`FRONT`): `SW1 osfp/2` (`DR4`) -> `SPP1 mpo/1` (`FRONT` of `Front only` `Sidepod L`), leaving `SPP1 mpo-r/1` on `FRONT` cross-rack.
    // - In-rack cable 3 (`REAR`): `SW1 osfp/3` (`DR4`) -> `SPP2 mpo/1` (`REAR` of `Rear only` `Sidepod R`), leaving `SPP2 mpo-r/1` on `REAR` cross-rack.
    let sfr: RackDesign = {
      ...newDesign('sfr-e2e', 'Acme Split-Face Rack', splitRack.id, 'SFR'),
      placements: [
        newPlacement('spp1', acmeSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', acmeSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pp1', acmeFiberHousing.id, 'PP1', { kind: 'rack', position: 48, face: 'rear' }),
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 42, face: 'rear' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
    };
    for (const [swPort, targetId] of [
      ['osfp/1', 'pp1'],
      ['osfp/2', 'spp1'],
      ['osfp/3', 'spp2'],
    ] as const) {
      const plan = planCable(
        lib,
        sfr,
        [{ placementId: 'sw1', portRef: swPort, connector: 1 }],
        [{ placementId: targetId, portRef: 'mpo/1', connector: 1 }],
        'mpo12-smf',
        'auto',
      );
      expect(plan.error).toBeUndefined();
      sfr = { ...sfr, cables: [...sfr.cables, ...plan.runs.map((r, i) => ({ ...r, id: `c-${targetId}-${i}` }))] };
    }
    sfr = {
      ...sfr,
      crossRack: toggleCrossRack(
        sfr,
        [
          { placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo-r/1', connector: 1 },
        ],
        lib,
      ).crossRack,
    };
    expect(designIssues(lib, sfr).placements.size).toBe(0);
    expect(designIssues(lib, sfr).cables.size).toBe(0);

    const r1 = addRowAfter(newLayout('dc-sfr-e2e', 'Split-Face Pod'));
    const a1 = addAisleAfter(r1.layout, r1.id!);
    const t1 = addTrayOver(a1.layout, a1.id!);
    const dcLayout = assignTiles(
      lib,
      (id) => (id === sfr.id ? sfr : undefined),
      t1.layout,
      [
        { rowId: r1.id!, tile: 0 },
        { rowId: r1.id!, tile: 2 },
      ],
      sfr.id,
    ).layout;

    const project: Project = {
      ...baseProject,
      devices: [...CATALOG_DEVICE_FIXTURES, acmeFiberHousing, acmeSidepodPanel],
      racks: [splitRack],
      rackDesigns: [sfr],
      layouts: [dcLayout],
    };

    const { doc, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    useAppStore.getState().setProject(project);
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', dcLayout.id);

    const root = createRoot(container as unknown as Element);
    cleanupFn = async () => {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (label: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
        expect(btn, `Expected button "${label}"`).toBeDefined();
        expect(btn.disabled).toBe(false);
        btn.dispatch('click');
      };

      // Open colo `C01` in the sidebar and reset zoom to 100% so the colo floor plan (`LayoutCanvas`) is active at normal zoom.
      act(() => {
        container
          .queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!
          .click();
      });
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });

      const selectRackOnCanvas = (assignmentId: string) => {
        const group = container.querySelector(`[data-rack-assignment="${assignmentId}"]`);
        expect(group, `Expected [data-rack-assignment="${assignmentId}"] on floor plan`).not.toBeNull();
        act(() => {
          doc.browserPointerClickSequence(group!.querySelector('rect')!);
        });
      };

      const colo = dcLayout.colos[0]!;
      const row = colo.rows[0]!;
      const [rackA, rackB] = dcLayout.assignments;
      const rackLabelA = displayRackLabel(rackA!, row, colo);
      const rackLabelB = displayRackLabel(rackB!, row, colo);

      // 1. Switch to `Cabling` mode and set `A` and `B`.
      act(() => {
        clickBtn('Cabling');
      });
      selectRackOnCanvas(rackA!.id);
      act(() => {
        clickBtn(`Set A = ${rackLabelA}`);
      });
      selectRackOnCanvas(rackB!.id);
      act(() => {
        clickBtn(`Set B = ${rackLabelB}`);
      });

      const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
      expect(sideCols()).toHaveLength(2);

      // Verify `CrossCablingPanel` groups and mirrored cell order on Side A:
      // - `PP1`: `front` (`MPO (rear)` mirrored `4, 3, 2, 1`)
      // - `SPP1`: `front` (`MPO` `1..4` + `MPO (rear)` `4..1`)
      // - `SPP2`: `rear` (`MPO` `1..4` + `MPO (rear)` `4..1`)
      const crossSummaryA = extractDeviceFaceSummary(sideCols()[0]!);
      expect(crossSummaryA).toEqual({
        PP1: [{ face: 'front', groups: [{ label: 'MPO (rear)', cells: ['4', '3', '2', '1'] }] }],
        SPP1: [
          {
            face: 'front',
            groups: [
              { label: 'MPO', cells: ['1', '2', '3', '4'] },
              { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] },
            ],
          },
        ],
        SPP2: [
          {
            face: 'rear',
            groups: [
              { label: 'MPO', cells: ['1', '2', '3', '4'] },
              { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] },
            ],
          },
        ],
      });

      // Pick all 3 cross-rack connectors (`PP1` `front` `1`, `SPP1` `front` `1`, `SPP2` `rear` `1`) on both A and B sides:
      const clickCrossPort = (sideIdx: 0 | 1, devLabel: string, expectedFace: 'front' | 'rear', groupLabel: string, portLabel: string) => {
        const devEl = sideCols()[sideIdx]!.queryAll(
          (el) =>
            el.classList.contains('cross-device') &&
            el.queryAll((n) => n.classList.contains('cross-device-name') && n.textContent.trim() === devLabel).length > 0,
        )[0]!;
        const faceEl = devEl.queryAll(
          (el) =>
            el.classList.contains('cross-face') &&
            el.queryAll((n) => n.classList.contains('cross-face-name') && n.textContent.trim() === expectedFace).length > 0,
        )[0];
        expect(faceEl, `Expected face "${expectedFace}" on ${devLabel}`).toBeDefined();
        const grpEl = faceEl.queryAll(
          (el) =>
            el.classList.contains('cross-group') &&
            el.childNodes.some((n) => n instanceof FakeElement && n.classList.contains('muted') && n.textContent.trim() === groupLabel),
        )[0]!;
        const btn = grpEl.queryAll(
          (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === portLabel,
        )[0]!;
        act(() => {
          btn.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
          doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
        });
      };

      for (const sideIdx of [0, 1] as const) {
        clickCrossPort(sideIdx, 'PP1', 'front', 'MPO (rear)', '1');
        clickCrossPort(sideIdx, 'SPP1', 'front', 'MPO (rear)', '1');
        clickCrossPort(sideIdx, 'SPP2', 'rear', 'MPO (rear)', '1');
      }

      act(() => {
        clickBtn('Assign 3 cables');
      });
      expect(useAppStore.getState().project.layouts[0]!.crossCables).toHaveLength(3);

      // 2. Switch to `Tracing` mode and set `A` and `B`.
      act(() => {
        clickBtn('Tracing');
      });
      selectRackOnCanvas(rackA!.id);
      act(() => {
        clickBtn(`Set A = ${rackLabelA}`);
      });
      selectRackOnCanvas(rackB!.id);
      act(() => {
        clickBtn(`Set B = ${rackLabelB}`);
      });

      const traceSummaryA = extractDeviceFaceSummary(sideCols()[0]!);
      expect(traceSummaryA.PP1).toEqual([
        { face: 'front', groups: [{ label: 'MPO (rear)', cells: ['4', '3', '2', '1'] }] },
        { face: 'rear', groups: [{ label: 'MPO', cells: ['1', '2', '3', '4'] }] },
      ]);
      // Rear-mounted `SW1`: `PSU` appears under `front`; `OSFP` + `SERVICE` + `MGMT` + `CONSOLE` appear under `rear`!
      expect(traceSummaryA.SW1!.map((f) => [f.face, f.groups.map((g) => g.label)])).toEqual([
        ['front', ['PSU']],
        ['rear', ['OSFP', 'SERVICE', 'MGMT', 'CONSOLE']],
      ]);
      expect(traceSummaryA.SPP1).toEqual([
        {
          face: 'front',
          groups: [
            { label: 'MPO', cells: ['1', '2', '3', '4'] },
            { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] },
          ],
        },
      ]);
      expect(traceSummaryA.SPP2).toEqual([
        {
          face: 'rear',
          groups: [
            { label: 'MPO', cells: ['1', '2', '3', '4'] },
            { label: 'MPO (rear)', cells: ['4', '3', '2', '1'] },
          ],
        },
      ]);

      // Clicking `☐ SPP1` picks all 8 ports across both `mpo` and `mpo-r` on `front`, then clicking `☑ SPP1` clears them.
      act(() => {
        clickBtn('☐ SPP1');
      });
      expect(sideCols()[0]!.textContent).toContain('8 picked');
      act(() => {
        clickBtn('☑ SPP1');
      });
      expect(sideCols()[0]!.textContent).toContain('whole rack');

      // Run `⌖ Trace` across the two racks and verify all 3 structured-cabling paths trace end-to-end.
      act(() => {
        clickBtn('⌖ Trace');
      });
      expect(container.textContent).toContain('15 links traced.');
      const liveTrace = useTraces.getState().traces[0]!;
      expect(liveTrace.links).toHaveLength(15); // 6 in-rack + 6 pass-through + 3 cross-rack

      const liveLib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const liveLayout = useAppStore.getState().project.layouts[0]!;
      const liveLookup = (id: string) => useAppStore.getState().project.rackDesigns.find((d) => d.id === id);
      const bypassed = bypassPassThrough(liveLib, liveTrace.links, liveLookup, liveLayout);
      expect(bypassed).toHaveLength(3);
      const collapsedDrawing = traceDrawing(liveLib, liveLookup, liveLayout, liveTrace, new Set(), true);
      expect(collapsedDrawing.nodes.map((n) => n.label)).toEqual(['SW1', 'SW1']);
      expect(collapsedDrawing.totalCables).toBe(3);

      // 3. Live reactivity: flipping `Sidepod L` from `front` to `rear` in the rack template, and flipping `PP1` from `rear` to `front`,
      // updates `TracePanel` immediately without re-picking the rack.
      act(() => {
        useAppStore.getState().upsert('racks', {
          ...splitRack,
          sideElements: splitRack.sideElements.map((el) => (el.id === 'sidepod-l' ? { ...el, faces: 'rear' } : el)),
        });
        const liveDesign = useAppStore.getState().project.rackDesigns[0]!;
        useAppStore.getState().upsert('rackDesigns', {
          ...liveDesign,
          placements: liveDesign.placements.map((p) =>
            p.id === 'pp1' ? { ...p, mount: { kind: 'rack', position: 48, face: 'front' } } : p,
          ),
        });
      });
      const updatedSummaryA = extractDeviceFaceSummary(sideCols()[0]!);
      expect(updatedSummaryA.SPP1!.map((f) => f.face)).toEqual(['rear']);
      expect(updatedSummaryA.PP1!.map((f) => [f.face, f.groups.map((g) => g.label)])).toEqual([
        ['front', ['MPO']],
        ['rear', ['MPO (rear)']],
      ]);

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
