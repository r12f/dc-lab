import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, withColo } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { DcSummaryPanel } from './dc-summary-panel';

describe('DcSummaryPanel', () => {
  it('surfaces over-length cross-rack cable warnings and port-attached breakout cable lines', () => {
    const swOsfp = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '4x200G'] })],
    });
    const mmcHousing = device({
      id: 'fh-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'ft1',
          formFactor: 'MMC-16',
          count: 18,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({ devices: [swOsfp, mmcHousing] });

    const rack = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    });
    rack.crossRack = toggleCrossRack(rack, [{ placementId: 'sw1', portRef: 'osfp/3' }], lib).crossRack;
    const designs = (id: string) => (id === rack.id ? rack : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'Hall 1'));
    const rowId = baseRow.id!;
    const layout: DcLayout = {
      ...withColo(baseRow.layout, { rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)) }),
      assignments: [
        { id: 'r2', rowId, startTile: 1, designId: rack.id, label: 'Row1-02' },
        { id: 'r16', rowId, startTile: 15, designId: rack.id, label: 'Row1-16' },
      ],
    };
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/3' }],
      'dac-800g',
    );
    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const html = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={wired} />);
    expect(html).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');
    expect(html).toContain('18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)');

    const assignedSingle = assignTiles(lib, designs, baseRow.layout, [{ rowId, tile: 0 }], rack.id).layout;
    expect(renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={assignedSingle} />)).toContain(
      '18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)',
    );
  });
});
