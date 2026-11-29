import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { effectiveLengthM } from '../design/cabling';
import { cableIssues } from '../design/connectors';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { CableRun, RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { crossCableWarnings, crossTraces, estimateRackPairLengthM, planCrossCables } from '../layout/cross-cables';
import { computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { paint } from '../../theme/paint';

const lib = new Library(SHIPPED_CATALOG, emptyProject());

describe('Cable maxLengthM enforcement in Rack Designer and DC Layout', () => {
  it('flags in-rack runs whose estimated or manual length exceeds maxLengthM and clears when within reach', () => {
    const design = newDesign('net-42', 'Spine Rack', 'network-42ru-600');
    design.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 41, face: 'front' }),
    );
    const dacRun: CableRun = {
      id: 'c-dac',
      mediaId: 'dac-800g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    design.cables.push(dacRun);

    // Estimated auto length between RU 1 and RU 41 is 3 m, exceeding 800G OSFP DAC maxLengthM = 2 m.
    expect(effectiveLengthM(lib, design, dacRun)).toBe(3);
    expect(cableIssues(lib, design, dacRun)).toEqual(['800G OSFP DAC length 3 m exceeds max 2 m']);

    const issues = designIssues(lib, design);
    expect(issues.count).toBe(1);
    expect(issues.cables.get('c-dac')).toEqual(['800G OSFP DAC length 3 m exceeds max 2 m']);

    // CablingView marks faulty runs in danger colour, and RackSummaryPanel surfaces the warning above BOM.
    const cablingLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(cablingLayout.runColor.get('c-dac')).toBe(paint.danger);

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(summaryHtml).toContain('SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m');

    // Switching to 800G OSFP AEC (`maxLengthM: 7`) at 3 m clears the problem; manual `lengthM: 10` > 7 m flags it again.
    const aecDesign: RackDesign = { ...design, cables: [{ ...dacRun, mediaId: 'aec-800g' }] };
    expect(designIssues(lib, aecDesign).count).toBe(0);

    const aecManualOver: RackDesign = { ...design, cables: [{ ...dacRun, mediaId: 'aec-800g', lengthM: 10 }] };
    expect(cableIssues(lib, aecManualOver, aecManualOver.cables[0])).toEqual([
      '800G OSFP AEC length 10 m exceeds max 7 m',
    ]);
    expect(designIssues(lib, aecManualOver).count).toBe(1);

    // Moving SW2 down to RU 3 reduces auto DAC length to 1 m <= 2 m (`0` problems).
    const closeDesign: RackDesign = {
      ...design,
      placements: [design.placements[0], { ...design.placements[1], mount: { kind: 'rack', position: 3, face: 'front' } }],
    };
    expect(effectiveLengthM(lib, closeDesign, dacRun)).toBe(1);
    expect(designIssues(lib, closeDesign).count).toBe(0);
  });

  it('flags cross-rack cables exceeding maxLengthM in computeDcMetrics, DcSummaryPanel, CrossCablingPanel, and CrossTrace', () => {
    const rackDesign = newDesign('net-42', 'Spine Rack', 'network-42ru-600');
    rackDesign.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    );
    rackDesign.crossRack = toggleCrossRack(
      rackDesign,
      [
        { placementId: 'sw1', portRef: 'osfp/3' },
        { placementId: 'sw1', portRef: 'osfp/4' },
      ],
      lib,
    ).crossRack;

    const designs = (id: string) => (id === 'net-42' ? rackDesign : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'Hall 1'));
    const rowId = baseRow.id!;
    const layoutWith20Tiles: DcLayout = {
      ...baseRow.layout,
      rows: baseRow.layout.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)),
      assignments: [
        { id: 'r2', rowId, startTile: 1, designId: 'net-42', label: 'Row1-02' },
        { id: 'r16', rowId, startTile: 15, designId: 'net-42', label: 'Row1-16' },
      ],
    };

    // Route between tile 2 (`Row1-02`) and tile 16 (`Row1-16`) is 13 m.
    expect(estimateRackPairLengthM(lib, designs, layoutWith20Tiles, 'r2', 'r16')).toBe(13);

    const planned = planCrossCables(
      lib,
      designs,
      layoutWith20Tiles,
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/3' }],
      'dac-800g',
    );
    expect(planned.error).toBeUndefined();

    const wiredLayout: DcLayout = {
      ...layoutWith20Tiles,
      crossCables: [{ id: 'xc-1', ...planned.cables[0] }],
    };

    expect(crossCableWarnings(lib, designs, wiredLayout)).toEqual([
      'Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m',
    ]);
    expect(computeDcMetrics(lib, designs, wiredLayout).warnings).toContain(
      'Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m',
    );
    expect(crossTraces(lib, designs, wiredLayout)[0]?.hasOverLength).toBe(true);

    // DcSummaryPanel (`DC totals`) and CrossCablingPanel both surface the over-length warning and mark over-length options.
    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={wiredLayout} />);
    expect(dcSummaryHtml).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');

    const crossPanelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={wiredLayout}
        sides={{ a: 'r2', b: 'r16' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossPanelHtml).toContain('13 m route');
    expect(crossPanelHtml).toContain('800G OSFP DAC (max 2 m &lt; 13 m)');
    expect(crossPanelHtml).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');

    // Multiple cables of the same over-length type between the same rack pair consolidate into a single `2×` warning;
    // switching to `aoc-800g` (`maxLengthM: 100`) clears all over-length warnings.
    const dualDacLayout: DcLayout = {
      ...wiredLayout,
      crossCables: [
        ...wiredLayout.crossCables!,
        {
          id: 'xc-2',
          mediaId: 'dac-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/4' }],
          to: [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/4' }],
        },
      ],
    };
    expect(crossCableWarnings(lib, designs, dualDacLayout)).toEqual([
      'Row1-02 ↔ Row1-16: 2× 800G OSFP DAC length 13 m exceeds max 2 m',
    ]);

    const aocLayout: DcLayout = {
      ...layoutWith20Tiles,
      crossCables: [{ id: 'xc-aoc', ...planned.cables[0], mediaId: 'aoc-800g' }],
    };
    expect(crossCableWarnings(lib, designs, aocLayout)).toEqual([]);
    expect(crossTraces(lib, designs, aocLayout)[0]?.hasOverLength).toBeUndefined();
  });
});
