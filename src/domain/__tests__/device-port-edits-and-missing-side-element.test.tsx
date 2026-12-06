import { beforeEach, describe, expect, it } from 'vitest';
import { emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_CATALOG } from '../../catalog';
import { useAppStore } from '../../state/store';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { planCable, usedConnectors } from '../design/cable-assign';
import { cableIssues } from '../design/connectors';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import type { RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom } from '../layout/metrics';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DesignInspector } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';

function makeLib(): Library {
  const { devices, racks, optics, cableMedia, variants, hiddenBuiltins, builtinProperties, builtinProfiles } =
    useAppStore.getState().project;
  return new Library(
    BUILTIN_CATALOG,
    { devices, racks, optics, cableMedia, variants },
    hiddenBuiltins,
    builtinProperties,
    builtinProfiles,
  );
}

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

describe('Devices port/PSU edits and Rack side-element removal consistency', () => {
  beforeEach(() => {
    useAppStore.getState().setProject(emptyProjectWithTestDevices('Test Project'));
  });

  it('prunes phantom cables on removed ports/PSUs, unlocks peer outlets, stops phantom BOM billing, and flags C14->C20 mismatches', () => {
    const store = useAppStore.getState();
    const swTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
    const customSw = swTpl.build('new-switch'); // 32x OSFP (`data/1..32`), 2x C14 PSUs (`psu/1..2`)
    store.upsert('devices', customSw);

    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const customRack = { ...structuredClone(baseRack), id: 'network-42ru-copy', name: 'Network Rack 42RU (copy)' };
    store.upsert('racks', customRack);

    const design = newDesign('rack-1', 'New rack design', customRack.id);
    design.placements.push(
      newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', customSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
    );
    design.cables.push(
      {
        id: 'c-data32',
        mediaId: 'aec-800g',
        from: [{ placementId: 'sw2', portRef: 'data/32' }],
        to: [{ placementId: 'sw1', portRef: 'data/32' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-data1',
        mediaId: 'aec-800g',
        from: [{ placementId: 'sw2', portRef: 'data/1' }],
        to: [{ placementId: 'sw1', portRef: 'data/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-psu1',
        mediaId: 'power-c13-c14',
        from: [{ placementId: 'sw2', portRef: 'psu/1' }],
        to: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-psu2',
        mediaId: 'power-c13-c14',
        from: [{ placementId: 'sw2', portRef: 'psu/2' }],
        to: [{ placementId: 'pdu1', portRef: 'bank-a-c13/2' }],
        route: 'left',
        quantity: 1,
      },
    );
    store.upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall 1'));
    store.upsert('layouts', {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row1-01' }],
    });

    // Baseline: 4 valid cables, 0 design issues.
    expect(designIssues(makeLib(), useAppStore.getState().project.rackDesigns[0]).count).toBe(0);

    // 1. Direct unreconciled check: shrinking OSFP 32 -> 16 flags missing port in `cableIssues` & unlocks peer outlets in `usedConnectors`.
    const shrunkLib = new Library(BUILTIN_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, 
        {
          ...customSw,
          psus: { ...customSw.psus!, count: 2, inlet: 'Busbar' },
          ports: customSw.ports.map((g) => (g.id === 'data' ? { ...g, count: 16 } : g)),
        },
      ],
      racks: [customRack],
    });
    expect(cableIssues(shrunkLib, design, design.cables[0])).toEqual([
      'A SW2 data/32: port does not exist on New switch',
      'B SW1 data/32: port does not exist on New switch',
    ]);
    expect(usedConnectors(design, shrunkLib).has('pdu1|bank-a-c13/1|')).toBe(false);

    // 2. Store edit: shrink OSFP Count 32 -> 16 and PSUs 2 -> 1 -> prunes `data/32` and `psu/2` while keeping `data/1` and `psu/1`.
    useAppStore.getState().upsert('devices', {
      ...customSw,
      psus: { ...customSw.psus!, count: 1, inlet: 'C14' },
      ports: customSw.ports.map((g) => (g.id === 'data' ? { ...g, count: 16 } : g)),
    });
    let updatedDesign = useAppStore.getState().project.rackDesigns[0];
    expect(updatedDesign.cables.map((c) => c.id)).toEqual(['c-data1', 'c-psu1']);

    // Peer outlet `PDU1 bank-a-c13/2` is immediately unlocked and reusable by `SW1 psu/1`.
    let lib = makeLib();
    const reusePlan = planCable(
      lib,
      updatedDesign,
      [{ placementId: 'sw1', portRef: 'psu/1' }],
      [{ placementId: 'pdu1', portRef: 'bank-a-c13/2' }],
      'power-c13-c14',
      'left',
    );
    expect(reusePlan.error).toBeUndefined();

    // 3. Changing PSU Inlet C14 -> C20 keeps `c-psu1` and flags the C20 vs C13 mismatch (`⚠ 1 problem`).
    useAppStore.getState().upsert('devices', {
      ...customSw,
      psus: { ...customSw.psus!, count: 1, inlet: 'C20' },
      ports: customSw.ports.map((g) => (g.id === 'data' ? { ...g, count: 16 } : g)),
    });
    lib = makeLib();
    updatedDesign = useAppStore.getState().project.rackDesigns[0];
    expect(updatedDesign.cables.map((c) => c.id)).toEqual(['c-data1', 'c-psu1']);
    expect(designIssues(lib, updatedDesign).cables.get('c-psu1')).toEqual(['A SW2 psu/1 is C20, cable end is C13']);

    // 4. Changing PSU Inlet -> Busbar and removing the OSFP port group prunes all remaining vanished-port cables from Rack BOM and DC BOM.
    useAppStore.getState().upsert('devices', {
      ...customSw,
      psus: { ...customSw.psus!, count: 2, inlet: 'Busbar' },
      ports: [],
    });
    lib = makeLib();
    updatedDesign = useAppStore.getState().project.rackDesigns[0];
    expect(updatedDesign.cables).toEqual([]);
    expect(buildRackBom(lib, updatedDesign).filter((l) => l.kind === 'cable')).toEqual([]);
    const designs = (id: string): RackDesign | undefined => (id === updatedDesign.id ? updatedDesign : undefined);
    expect(buildDcBom(lib, designs, useAppStore.getState().project.layouts[0]).filter((l) => l.kind === 'cable')).toEqual([]);
  });

  it('excludes unmounted side-element PDUs from Rack/DC BOM and metrics while surfacing warnings and never billing 0 m cords', () => {
    const store = useAppStore.getState();
    const swTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
    const customSw = swTpl.build('new-switch');
    store.upsert('devices', customSw);

    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const customRack = { ...structuredClone(baseRack), id: 'network-42ru-copy', name: 'Network Rack 42RU (copy)' };
    store.upsert('racks', customRack);

    const design = newDesign('rack-1', 'New rack design', customRack.id);
    design.placements.push(
      newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', customSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
    );
    design.cables.push(
      {
        id: 'c-data1',
        mediaId: 'aec-800g',
        from: [{ placementId: 'sw2', portRef: 'data/1' }],
        to: [{ placementId: 'sw1', portRef: 'data/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-psu1',
        mediaId: 'power-c13-c14',
        from: [{ placementId: 'sw1', portRef: 'psu/1' }],
        to: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-psu2',
        mediaId: 'power-c13-c14',
        from: [{ placementId: 'sw2', portRef: 'psu/1' }],
        to: [{ placementId: 'pdu1', portRef: 'bank-a-c13/2' }],
        route: 'left',
        quantity: 1,
      },
    );
    store.upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall 1'));
    store.upsert('layouts', {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row1-01' }],
    });

    // Remove `PDU bay L` (`pdu-bay-l`) from `Network Rack 42RU (copy)` in `Racks`.
    useAppStore.getState().upsert('racks', {
      ...customRack,
      sideElements: customRack.sideElements.filter((e) => e.id !== 'pdu-bay-l'),
    });

    const lib = makeLib();
    const updatedDesign = useAppStore.getState().project.rackDesigns[0];
    const metrics = computeRackMetrics(lib, updatedDesign);
    const issues = designIssues(lib, updatedDesign);

    // 1. Placement problem + cable issues are both flagged, and the unmounted PDU is excluded from mounted deviceCount and supplyCapacityW.
    expect(metrics.deviceCount).toBe(2);
    expect(metrics.supplyCapacityW).toBe(0);
    expect(issues.placements.get('pdu1')).toEqual(['Unknown side element']);
    expect(issues.cables.get('c-psu1')).toEqual(['B PDU1 bank-a-c13/1: PDU1 is in unknown side element "pdu-bay-l"']);
    expect(issues.cables.get('c-psu2')).toEqual(['B PDU1 bank-a-c13/2: PDU1 is in unknown side element "pdu-bay-l"']);

    // 2. Rack BOM tree & Export CSV stay 1:1 with flat BOM and DC BOM, excluding unmounted `PDU1` and `0 m` power cords.
    const flatBom = buildRackBom(lib, updatedDesign);
    const treeBom = buildRackBomTree(lib, updatedDesign)!;
    const sumByKind = (ls: { kind: string; qty: number }[], k: string) =>
      ls.filter((l) => l.kind === k).reduce((n, l) => n + l.qty, 0);
    for (const k of ['rack', 'device', 'optic', 'cable']) {
      expect(sumByKind(treeLines(treeBom), k), k).toBe(sumByKind(flatBom, k));
    }

    const csv = bomTreeToCsv(treeBom);
    expect(csv).not.toContain('missing side element');
    expect(csv).not.toContain('0U Single-Phase PDU 9kW 240V');
    expect(csv).not.toContain('0 m');

    const designs = (id: string): RackDesign | undefined => (id === updatedDesign.id ? updatedDesign : undefined);
    const dcCsv = bomToCsv(buildDcBom(lib, designs, useAppStore.getState().project.layouts[0]), []);
    expect(dcCsv).not.toContain('0U Single-Phase PDU 9kW 240V');
    expect(dcCsv).not.toContain('0 m');

    // 3. RackSummaryPanel (`BOM & metrics`) surfaces both placement and cable warnings, and DesignInspector lets the user select `PDU1`.
    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={updatedDesign} />);
    expect(summaryHtml).toContain('PDU1: Unknown side element');
    expect(summaryHtml).toContain('SW1 psu/1 → PDU1 bank-a-c13/1: B PDU1 bank-a-c13/1: PDU1 is in unknown side element &quot;pdu-bay-l&quot;');

    const deviceTabHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={updatedDesign}
        editor={noopEditor}
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(deviceTabHtml).toContain('Unmounted devices');
    expect(deviceTabHtml).toContain('PDU1 · 0U Single-Phase PDU 9kW 240V ⚠');
  });
});
