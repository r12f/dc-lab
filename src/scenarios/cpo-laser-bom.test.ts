import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree } from '../domain/bom/rack-bom-tree';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import { findProfile } from '../domain/device/breakout';
import { resolvePort } from '../domain/device/port-settings';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { newLayout, newRow, withColo } from '../domain/layout/factory';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { newOptic } from '../domain/optics/factory';
import { compatibleCables, portConnectors } from '../domain/ports/optic-match';
import { estimateTopoBom } from '../domain/topo/bom';
import { topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { device, library, portGroup, rackDesign } from '../test/builders';

describe('CPO ELSFP laser module resolution and BOM billing across Rack, DC, and Topo', () => {
  it('ignores speedGbps on 0G laser cages, exposes no cable connectors, and bills ELSFP modules in Rack, DC, and Topo BOMs', () => {
    const rawSpeedElsfp = {
      ...newOptic('elsfp-raw-800g', 'module'),
      name: 'Acme Raw 800G ELSFP 12W',
      formFactor: 'ELSFP',
      powerW: 12,
    };
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-switch');
    cpo.name = 'Acme CPO Switch';
    cpo.ports = cpo.ports.map((g) => (g.id === 'els' ? { ...g, count: 8 } : g));
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '1x800G', reach: 'DR8' },
          els: { opticId: rawSpeedElsfp.id },
        },
        overrides: {},
      },
    ];

    const peerSwitch = device({
      id: 'peer-osfp-sw',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
    });
    const lib = library({ optics: [rawSpeedElsfp], devices: [cpo, peerSwitch] });
    const elsGroup = cpo.ports.find((g) => g.id === 'els')!;

    const profile = findProfile(cpo);
    const resolvedEls1 = resolvePort(lib, cpo, 'els/1', profile);
    expect(resolvedEls1?.optic?.id).toBe(rawSpeedElsfp.id);
    expect(portConnectors(elsGroup, resolvedEls1?.optic)).toBeUndefined();
    expect(compatibleCables(lib, elsGroup, resolvedEls1?.optic)).toEqual([]);

    const design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: 'network-42ru-600',
      placements: [newPlacement('p-cpo', cpo.id, 'CPO1', { kind: 'rack', position: 1, face: 'front' })],
    });
    expect(buildRackBom(lib, design).find((l) => l.itemTypeId === rawSpeedElsfp.id)).toMatchObject({
      qty: 8,
      unitW: 12,
    });
    const rackTree = buildRackBomTree(lib, design)!;
    const cpoNode = rackTree.children[0]!.children.find((n) => n.line?.itemTypeId === cpo.id)!;
    expect(cpoNode.children.find((n) => n.line?.itemTypeId === rawSpeedElsfp.id)?.line).toMatchObject({
      qty: 8,
      unitW: 12,
    });
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(cpo.power.typicalW + 96);
    expect(metrics.maxW).toBe(cpo.power.maxW + 96);

    const layout = {
      ...withColo(newLayout('hall-1', 'Hall 1'), { rows: [newRow('row-1', 'Row 1')], sequence: ['row-1'] }),
      assignments: [
        { id: 'a1', rowId: 'row-1', startTile: 0, designId: design.id, label: 'Row1-01' },
        { id: 'a2', rowId: 'row-1', startTile: 1, designId: design.id, label: 'Row1-02' },
      ],
    };
    const dcLookup = (id: string) => (id === design.id ? design : undefined);
    expect(buildDcBom(lib, dcLookup, layout).find((l) => l.itemTypeId === rawSpeedElsfp.id)).toMatchObject({
      qty: 16,
      unitW: 12,
    });
    expect(computeDcMetrics(lib, dcLookup, layout).typicalW).toBe((cpo.power.typicalW + 96) * 2);

    const yaml = `schema: dc-lab/topology@1
name: cpo-test
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: acme-cpo-switch
    ports:
      up: p{1-2}
  t1:
    role: leaf
    count: 2
    device_type: peer-osfp-sw
    ports:
      down: { ports: "p{1-2}", optic: osfp-800g-dr8-ihs }
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mmc-mpo16-smf
`;
    const virtual = parseVirtual(yaml);
    const hw = topoHardware(lib, virtual);
    const topoBom = estimateTopoBom(lib, virtual, {}, hw);
    expect(topoBom.lines.find((l) => l.itemTypeId === rawSpeedElsfp.id)).toMatchObject({ qty: 16, unitW: 12 });
  });
});
