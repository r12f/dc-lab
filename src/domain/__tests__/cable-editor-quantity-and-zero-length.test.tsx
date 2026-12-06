import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { cableIssues } from '../design/connectors';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { buildDcBom } from '../layout/metrics';
import { CableEditor } from '../../features/designer/cable-editor';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import type { CableRun } from '../design/types';

const noopEditor = {} as DesignEditor;

describe('Rack Designer CableEditor bound-port Quantity and manual Length m = 0 handling', () => {
  it('disallows Quantity > 1 on bound port runs in CableEditor and flags bound runs with quantity > 1 in cableIssues while allowing Port = any runs', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const design = newDesign('d1', 'New rack design', 'network-42ru-600');
    const sw1 = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' });
    const sw2 = newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 12, face: 'front' });
    design.placements.push(sw1, sw2);

    const unboundRun: CableRun = {
      id: 'u1',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 4,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
    };
    const boundSingleRun: CableRun = {
      id: 'b1',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 1,
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    };

    const unboundDesign = { ...design, cables: [unboundRun] };
    expect(cableIssues(lib, unboundDesign, unboundRun)).toEqual([]);

    const boundSingleHtml = renderToStaticMarkup(
      <CableEditor lib={lib} design={{ ...design, cables: [boundSingleRun] }} editor={noopEditor} c={boundSingleRun} />,
    );
    expect(boundSingleHtml).toMatch(/Quantity<\/span><input[^>]*disabled=""/);

    const boundOverQtyRun: CableRun = { ...boundSingleRun, quantity: 4 };
    const overDesign = { ...design, cables: [boundOverQtyRun] };
    expect(cableIssues(lib, overDesign, boundOverQtyRun)).toEqual([
      'SW1 osfp/1 is already connected',
      'SW2 osfp/1 is already connected',
    ]);
    expect(designIssues(lib, overDesign).count).toBe(2);
  });

  it('requires Length m > 0, flags manual lengthM <= 0, and preserves wired cable BOM and active power via estimated length', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      variants: [
        {
          id: 'aec-800g-acme',
          name: 'Acme SKU-AEC-800',
          target: 'cable',
          itemId: 'aec-800g',
          vendor: 'Acme',
          model: 'SKU-AEC-800',
          specs: { typicalW: 10 },
          properties: {},
        },
      ],
    });

    const design = newDesign('d1', 'New rack design', 'network-42ru-600');
    const sw1 = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' });
    const sw2 = newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 12, face: 'front' });
    design.placements.push(sw1, sw2);
    design.bomItems = { 'aec-800g': 'aec-800g-acme' };

    const zeroLenRun: CableRun = {
      id: 'r2',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 1,
      lengthM: 0,
      from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
    };
    design.cables.push(zeroLenRun);

    const html = renderToStaticMarkup(<CableEditor lib={lib} design={design} editor={noopEditor} c={zeroLenRun} />);
    expect(html).toMatch(/Length m<\/span><input[^>]*min="0\.5"/);

    // Flags 0 m manual override as a cable problem
    expect(cableIssues(lib, design, zeroLenRun)).toContain('800G OSFP AEC: cable length must be greater than 0 m');
    expect(designIssues(lib, design).count).toBe(1);

    // Does NOT silently drop the wired cable or its 20 W active power from Rack totals, Rack BOM, or DC BOM
    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    expect(computeRackMetrics(lib, design).typicalW).toBe(swDef.power.typicalW * 2 + 20);

    const rackLine = buildRackBom(lib, design).find((l) => l.itemTypeId === 'aec-800g')!;
    expect(rackLine).toMatchObject({ qty: 1, unitW: 20 });

    const csv = bomTreeToCsv(buildRackBomTree(lib, design)!);
    expect(csv).toContain('2,800G OSFP AEC 1 m,Cable,Acme SKU-AEC-800,1,,20,20,');

    const layout = newLayout('dc1', 'DC 1');
    layout.colos[0]!.rows = [{ id: 'row1', name: 'Row 1', tileCount: 2, tileWidthMm: 600, tileDepthMm: 1000, powerBudgetKw: 50, frontFacing: 'east' }];
    layout.colos[0]!.sequence = ['row1'];
    layout.assignments = [{ id: 'a1', rowId: 'row1', startTile: 0, designId: 'd1', label: 'R1' }];
    const dcLine = buildDcBom(lib, (id) => (id === 'd1' ? design : undefined), layout).find((l) => l.itemTypeId === 'aec-800g')!;
    expect(dcLine).toMatchObject({ qty: 1, unitW: 20 });
  });
});
