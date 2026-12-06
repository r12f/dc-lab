import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { bomToCsv, bomTreeToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree, treeLines } from '../domain/bom/rack-bom-tree';
import { lineTotalW } from '../domain/bom/types';
import { isCompatibleCableRun } from '../domain/design/cabling';
import { reconcileDesignPorts } from '../domain/design/cross-rack';
import { designIssues, rackDesignCableWarnings } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import { newLayout } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../domain/layout/metrics';
import { reconcileTrace, traceDrawing, traceTopology } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { newCable } from '../domain/optics/factory';
import type { CableMedia } from '../domain/optics/types';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { TracePanel } from '../features/layout/trace-panel';
import { TraceView } from '../features/layout/trace-view';
import { useAppStore } from '../state/store';
import { useTraces } from '../state/traces';
import { device, library, portGroup, project, rackDesign } from '../test/builders';
import { cleanup, clickButton, render } from '../test/ui';

afterEach(() => {
  cleanup();
  useTraces.getState().clear();
});

describe('incompatible in-rack cables across BOM, power, and Topo tracing', () => {
  it('excludes incompatible OSFP AEC runs from Rack/DC BOM, active power, CSV, and TracePanel while keeping warnings', async () => {
    const vendoraAec: CableMedia = {
      ...newCable('vendora-800g-osfp-aec'),
      name: 'VendorA 800G OSFP AEC',
      type: 'aec',
      speedGbps: 800,
      powerWPerEnd: 10,
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    };
    const swOsfp = device({
      id: 'sw-osfp',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [swOsfp], cableMedia: [vendoraAec] });

    const baseDesign = rackDesign({
      id: 'switch-rack',
      templateId: 'network-48ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        { id: 'c1', mediaId: vendoraAec.id, from: [{ placementId: 'sw2', portRef: 'osfp/1' }], to: [{ placementId: 'sw1', portRef: 'osfp/1' }], route: 'left', quantity: 1 },
        { id: 'c2', mediaId: vendoraAec.id, from: [{ placementId: 'sw2', portRef: 'osfp/2' }], to: [{ placementId: 'sw1', portRef: 'osfp/2' }], route: 'left', quantity: 1 },
      ],
    });
    const rowAdded = addRowAfter(newLayout('hall-a', 'Hall A'));
    const layout: DcLayout = {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: baseDesign.id, label: 'Row1-01' }],
    };

    expect(baseDesign.cables.every((c) => isCompatibleCableRun(lib, baseDesign, c))).toBe(true);
    expect(computeRackMetrics(lib, baseDesign).typicalW).toBe(3240);
    const beforeAecLine = buildRackBom(lib, baseDesign).find((l) => l.itemTypeId === vendoraAec.id)!;
    expect(beforeAecLine).toMatchObject({ qty: 2, unitW: 20 });
    expect(lineTotalW(beforeAecLine)).toBe(40);

    const beforeLookup = (id: string) => (id === baseDesign.id ? baseDesign : undefined);
    const sideA = { assignmentId: 'a1', ports: [{ placementId: 'sw1', portRef: 'osfp/1' }, { placementId: 'sw1', portRef: 'osfp/2' }] };
    const sideB = { assignmentId: 'a1', ports: [{ placementId: 'sw2', portRef: 'osfp/1' }, { placementId: 'sw2', portRef: 'osfp/2' }] };
    const beforeTrace = traceTopology(lib, beforeLookup, layout, sideA, sideB);
    expect(beforeTrace.links).toHaveLength(2);
    const savedTrace = { id: 'trace-1', name: 'Row1-01 · SW1 → SW2', layoutId: layout.id, a: sideA, b: sideB, ...beforeTrace };
    expect(renderToStaticMarkup(<TraceView lib={lib} designs={beforeLookup} layout={layout} trace={savedTrace} />)).toContain('VendorA 800G OSFP AEC');

    const dr8Design = reconcileDesignPorts(lib, {
      ...baseDesign,
      placements: baseDesign.placements.map((p) => ({ ...p, groupSettings: { osfp: { reach: 'DR8' } } })),
    });
    const dr8Lookup = (id: string) => (id === dr8Design.id ? dr8Design : undefined);

    expect(dr8Design.cables.every((c) => !isCompatibleCableRun(lib, dr8Design, c))).toBe(true);
    expect(designIssues(lib, dr8Design).count).toBe(4);
    expect(rackDesignCableWarnings(lib, dr8Design)).toEqual([
      'SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/1.1 → SW1 osfp/1.1: B SW1 osfp/1.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/2.1 → SW1 osfp/2.1: A SW2 osfp/2.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/2.1 → SW1 osfp/2.1: B SW1 osfp/2.1 is MPO-16, cable end is OSFP',
    ]);

    expect(computeRackMetrics(lib, dr8Design).typicalW).toBe(3200);
    expect(computeRackMetrics(lib, dr8Design).maxW).toBe(5600);
    const afterRackBom = buildRackBom(lib, dr8Design);
    expect(afterRackBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')).toMatchObject({ qty: 16 });
    expect(afterRackBom.some((l) => l.kind === 'cable')).toBe(false);

    const afterRackTree = buildRackBomTree(lib, dr8Design)!;
    expect(treeLines(afterRackTree).some((l) => l.kind === 'cable')).toBe(false);
    expect(bomTreeToCsv(afterRackTree)).not.toContain('VendorA 800G OSFP AEC');
    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={dr8Design} />);
    expect(rackSummaryHtml).toContain('3.20 kW');
    expect(rackSummaryHtml).toContain('SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP');
    expect(rackSummaryHtml).not.toContain('VendorA 800G OSFP AEC');

    const dcMetrics = computeDcMetrics(lib, dr8Lookup, layout);
    expect(dcMetrics.typicalW).toBe(3200);
    expect(dcMetrics.rows[0]?.hasProblem).toBe(true);
    const dcBom = buildDcBom(lib, dr8Lookup, layout);
    expect(dcBom.some((l) => l.kind === 'cable')).toBe(false);
    expect(buildDcBomGroups(lib, dr8Lookup, layout).inRack.some((l) => l.kind === 'cable')).toBe(false);
    expect(bomToCsv(dcBom)).not.toContain('VendorA 800G OSFP AEC');
    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={dr8Lookup} layout={layout} />);
    expect(dcSummaryHtml).toContain('Row1-01: SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP');
    expect(dcSummaryHtml).not.toContain('VendorA 800G OSFP AEC');

    const sw1All = { assignmentId: 'a1', ports: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 1 }] };
    const sw2All = { assignmentId: 'a1', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw2', portRef: 'osfp/2', connector: 1 }] };
    expect(traceTopology(lib, dr8Lookup, layout, sw1All, sw2All).links).toEqual([]);
    expect(reconcileTrace(lib, dr8Lookup, layout, savedTrace)).toBeUndefined();
    expect(traceDrawing(lib, dr8Lookup, layout, savedTrace)).toMatchObject({ nodes: [], edges: [] });

    const prevProject = useAppStore.getState().project;
    try {
      useAppStore.getState().setProject(project({ devices: [swOsfp], cableMedia: [vendoraAec], rackDesigns: [baseDesign], layouts: [layout] }));
      useTraces.getState().add(savedTrace);
      expect(useTraces.getState().traces).toHaveLength(1);
      useAppStore.getState().update('rackDesigns', baseDesign.id, (d) => ({
        ...d,
        placements: d.placements.map((p) => ({ ...p, groupSettings: { osfp: { reach: 'DR8' } } })),
      }));
      expect(useTraces.getState().traces).toEqual([]);
      expect(useTraces.getState().openId).toBeUndefined();
    } finally {
      useAppStore.getState().setProject(prevProject);
    }

    const view = await render(<TracePanel lib={lib} designs={dr8Lookup} layout={layout} sides={{ a: sw1All, b: sw2All }} onSides={() => {}} />);
    clickButton(view.container, (el) => el.textContent.includes('Trace'), 'Trace button');
    expect(view.container.textContent).toContain('No path from A to B.');
    expect(view.container.textContent).not.toContain('links traced');
    expect(useTraces.getState().traces).toEqual([]);
  });
});
