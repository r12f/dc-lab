import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import type { PropertyDef } from '../properties/types';
import { bomToCsv, bomTreeToCsv } from './csv';
import { buildRackBom } from './rack-bom';
import type { BomNode } from './rack-bom-tree';

describe('bomToCsv custom property columns', () => {
  it('renders visible device and rack custom property values, applies defaults, and omits hidden properties', () => {
    const lead: PropertyDef = {
      id: 'lead',
      name: 'Lead time',
      appliesTo: ['device'],
      type: 'number',
      unit: 'weeks',
      showInBom: true,
      defaultValue: 8,
    };
    const site: PropertyDef = {
      id: 'site',
      name: 'Site',
      appliesTo: ['rack'],
      type: 'select',
      options: ['A', 'B'],
      showInBom: true,
    };
    const hidden: PropertyDef = {
      id: 'secret',
      name: 'Internal',
      appliesTo: ['device'],
      type: 'text',
      showInBom: false,
    };

    const sw = device({ id: 'sw-osfp', name: 'Core Switch' });
    const srv = device({ id: 'srv-compute', name: 'Compute Server', category: 'server' });
    const frame = rackFrame({ id: 'rack-net', name: 'Network Rack' });
    const lib = library({
      devices: [sw, srv],
      racks: [frame],
      builtinProperties: {
        [sw.id]: { lead: 20, secret: 'x' },
        [frame.id]: { site: 'B' },
      },
    });

    const d = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p2', srv.id, 'S1', { kind: 'rack', position: 5, face: 'front' }),
      ],
    });

    const csv = bomToCsv(buildRackBom(lib, d), [lead, site, hidden]).split('\n');
    expect(csv[0]).toBe('Item,Category,Vendor / Model (PN),Lead time,Site,Qty,SI may adjust,Unit W,Total W,Notes');
    expect(csv.find((l) => l.startsWith('Network Rack'))).toContain(',,B,1,');
    expect(csv.find((l) => l.startsWith('Core Switch'))).toContain(',20 weeks,,1,');
    expect(csv.find((l) => l.startsWith('Compute Server'))).toContain(',8 weeks,,1,');
    expect(csv.join('\n')).not.toContain('Internal');
  });

  it('includes optic and cable custom properties on their BOM lines', () => {
    const def: PropertyDef = { id: 'mfg', name: 'MFG', appliesTo: ['optic', 'cable'], type: 'text', showInBom: true };
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
    });
    const frame = rackFrame({ id: 'rack-net' });
    const lib = library({
      devices: [sw],
      racks: [frame],
      builtinProperties: {
        'osfp-800g-2xdr4-ihs': { mfg: 'Acme' },
        'mpo12-smf': { mfg: 'FiberCo' },
      },
    });
    const pl = newPlacement('p', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    pl.groupSettings = {
      osfp: { mode: '2x400G', reach: '2xDR4', opticId: 'osfp-800g-2xdr4-ihs', cableId: 'mpo12-smf' },
    };
    const d = rackDesign({ id: 'd', templateId: frame.id, placements: [pl] });

    const csv = bomToCsv(buildRackBom(lib, d), [def]);
    expect(csv).toMatch(/800G OSFP 2xDR4\+ IHS,Optic,[^\n]*,Acme,8,/);
    expect(csv).toMatch(/MPO-12[^\n]*,Cable,[^\n]*,FiberCo,16,/);
  });
});

const line = (item: string, qty: number) => ({
  key: item,
  kind: 'device' as const,
  item,
  category: 'C',
  vendorModel: 'V',
  qty,
  unitW: 0,
  notes: [],
});

describe('bomTreeToCsv', () => {
  it('emits Level column with rack at 0, frame/side elements at 1, devices at 2, and children at 3', () => {
    const root: BomNode = {
      key: 'r',
      label: 'Rack',
      children: [
        {
          key: 'f',
          label: 'Rack frame (42U)',
          line: line('Rack frame (42U)', 1),
          children: [
            {
              key: 's',
              label: 'SW',
              line: line('SW', 2),
              children: [{ key: 'o', label: 'Optic', line: line('Optic', 8), children: [] }],
            },
          ],
        },
      ],
    };
    const rows = bomTreeToCsv(root)
      .split('\n')
      .map((r) => r.split(','));
    expect(rows[0]!.slice(0, 2)).toEqual(['Level', 'Item']);
    expect(rows.slice(1).map((r) => [r[0], r[1]])).toEqual([
      ['0', 'Rack'],
      ['1', 'Rack frame (42U)'],
      ['2', 'SW'],
      ['3', 'Optic'],
    ]);
    expect(rows[1]!.slice(2).every((c) => c === '')).toBe(true);
  });
});
