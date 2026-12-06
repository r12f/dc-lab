import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { parseVirtual } from '../topo/virtual';
import { synthesizeDcLayoutFromTopo } from './from-topo';

describe('synthesizeDcLayoutFromTopo multi-connector passive housings', () => {
  it('uses exact cable quantities from estimateTopoBom for multi-connector passive fiber housings', () => {
    const sw = device({
      id: 'sw-osfp',
      name: '64x800G Switch',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      depthMm: 800,
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 64,
          speedGbps: 800,
          lanes: 8,
        }),
      ],
    });
    const housing = device({
      id: 'fh-dual-mmc',
      name: 'Dual-MMC Fiber Housing',
      category: 'patch-panel',
      height: { units: 4, system: 'RU' },
      depthMm: 300,
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
        portGroup({
          id: 'fm2',
          label: 'FM2',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm2', rearLabel: 'RM2', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({ devices: [sw, housing] });
    const v = parseVirtual(`schema: dc-lab/topology@1
name: housing-synth
device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`);
    const leafRack = rackDesign({ id: 'leaf-rack', name: 'Leaf Rack', templateId: 'network-42ru-600', abbr: 'LR' });
    leafRack.placements.push(newPlacement('l1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    const fhRack = rackDesign({ id: 'fh-rack', name: 'FH Rack', templateId: 'network-42ru-600', abbr: 'FHR' });
    fhRack.placements.push(newPlacement('p1', housing.id, 'FH1', { kind: 'rack', position: 38, face: 'front' }));

    const synth = synthesizeDcLayoutFromTopo({
      lib,
      topo: v,
      rackDesigns: [leafRack, fhRack],
      groupRackDesignOverrides: { leaf: leafRack.id, fh1: fhRack.id, fh2: fhRack.id },
    });
    expect(synth.problems).toEqual([]);
    expect(synth.cableStats.crossRackCables + synth.cableStats.inRackCables).toBe(3);
  });
});
