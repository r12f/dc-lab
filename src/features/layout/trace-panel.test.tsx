import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { TracePanel } from './trace-panel';

describe('TracePanel', () => {
  it('falls back to a non-empty rack label in Set A/B controls when an imported assignment has a blank label', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const leaf = rackDesign({
      id: 'leaf',
      name: 'Leaf Rack',
      templateId: frame.id,
      abbr: 'LF',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);

    const importedLayout: DcLayout = {
      ...withColo(newLayout('dc-imp', 'Imported Hall'), {
        rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 1'), newRow('r3', '')],
        sequence: ['r1', 'r2', 'r3'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'leaf', label: '' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'leaf', label: 'TOR-01' },
        { id: 'a3', rowId: 'r2', startTile: 0, designId: 'leaf', label: 'TOR-01' },
      ],
    };

    const tracingHtml = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={designs}
        layout={importedLayout}
        selectedRackId="a1"
        sides={{ a: { assignmentId: 'a1' } }}
        onSides={() => {}}
      />,
    );
    expect(tracingHtml).toContain('Set A = C01-Row1-01');
    expect(tracingHtml).toContain('Set B = C01-Row1-01');
    expect(tracingHtml).toContain('C01-Row1-01 · Leaf Rack');
  });

  it('lists every cable port of every device in the rack picker and highlights only the picked port', () => {
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      ports: [
        portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
        portGroup({ id: 'console', role: 'console', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
      ],
    });
    const fh = device({
      id: 'fh-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 40,
          speedGbps: 0,
          lanes: 16,
          connectorsPerPort: 2,
          connectorLayout: 'stacked-top-down',
          cableGender: 'male',
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
      ],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw, fh], racks: [frame] });
    const d1 = rackDesign({
      id: 'd1',
      name: 'd1',
      templateId: frame.id,
      placements: [
        newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('fh', fh.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
    });
    const designs = (id: string) => (id === 'd1' ? d1 : undefined);
    const layout = {
      id: 'l',
      assignments: [{ id: 'r1', rowId: 'x', startTile: 0, designId: 'd1', label: 'R1' }],
      crossCables: [],
    } as unknown as DcLayout;

    const html = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={designs}
        layout={layout}
        sides={{ a: { assignmentId: 'r1', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] } }}
        onSides={() => {}}
      />,
    );
    expect(html.match(/class="cross-port selected"/g)).toHaveLength(1);
    expect(html.match(/class="cross-port/g)!.length).toBeGreaterThan(80 + 64);
  });

  it('renders distinct A/B sub-port buttons for dual-receptacle transceivers and highlights only the picked leg', () => {
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const spine = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
          groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
        },
      ],
    });
    const row = addRowAfter(newLayout('dc-spine', 'DC Spine'));
    const spineLayout: DcLayout = {
      ...row.layout,
      assignments: [{ id: 'r1', rowId: row.id!, startTile: 0, designId: 'spine-rack', label: 'Row1-01' }],
    };

    const panelHtml = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={(id) => (id === 'spine-rack' ? spine : undefined)}
        layout={spineLayout}
        sides={{ a: { assignmentId: 'r1', ports: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }] } }}
        onSides={() => {}}
      />,
    );
    expect(panelHtml).toContain('title="SW1 OSFP 1A"');
    expect(panelHtml).toContain('title="SW1 OSFP 1B"');
    expect(panelHtml).toContain('title="SW1 OSFP 2A"');
    expect(panelHtml).toContain('title="SW1 OSFP 2B"');
    expect(panelHtml).toContain('>1A<');
    expect(panelHtml).toContain('>1B<');
    expect(panelHtml.match(/class="cross-port selected"/g)).toHaveLength(1);
    expect(panelHtml).toContain('1 picked');
  });
});
