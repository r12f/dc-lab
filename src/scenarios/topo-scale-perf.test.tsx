import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { estimateTopoBom } from '../domain/topo/bom';
import { deviceIdProblems, previewGroupIds, supportedIdVariables } from '../domain/topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram } from '../domain/topo/diagram';
import { compatibleLinkCables, hardwareProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { TopoDiagramView } from '../features/topo/topo-diagram';
import { device, library, portGroup } from '../test/builders';

const SCALE_131K_2M_YAML = `schema: dc-lab/topology@1
name: cluster-131k-2m
dc:
  id: dc1
device_set_groups:
  server:
    role: nic
    count: 131072
    device_type: srv-800g
    id_format: "{dc.id}-p{pod:2}-su{su:3}-nic{set.device.index:2}"
    partitions:
      - { key: pod, count: 16 }
      - { key: su, count: 256, per: pod }
    ports:
      nic: { ports: "be{1-4}{a,b}", optic: osfp-800g-2xdr4 }
  t0:
    role: tor
    count: 16384
    device_type: sw-800g
    id_format: "{dc.id}-p{pod:2}-su{su:3}-t0-{plane}"
    partitions:
      - { key: pod, count: 16 }
      - { key: su, count: 256, per: pod }
      - { key: plane, count: 4, per: su }
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16384
    device_type: sw-800g
    id_format: "{dc.id}-p{pod:2}-pl{plane}-r{rail}-t1-{set.device.index:2}"
    partitions:
      - { key: pod, count: 16 }
      - { key: plane, count: 4, per: pod }
      - { key: rail, count: 4, per: plane }
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4096
    device_type: sw-800g
    id_format: "{dc.id}-pl{plane}-r{rail}-b{block}-t2-{set.device.index:2}"
    partitions:
      - { key: plane, count: 4 }
      - { key: rail, count: 4, per: plane }
      - { key: block, count: 4, per: rail }
    ports:
      down: { ports: "osfp{1-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${pod}-\${su}", ports: nic }
    to:   { group: t0,     key: "\${pod}-\${su}", ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo12-smf
  - name: t0-t1
    from: { group: t0, key: "\${pod}-\${plane}", ports: up }
    to:   { group: t1, key: "\${pod}-\${plane}", ports: down }
    pattern: { type: round-robin, per_pair: 32 }
    cable: mpo12-smf
  - name: t1-t2
    from: { group: t1, key: "\${plane}-\${rail}", ports: up }
    to:   { group: t2, key: "\${plane}-\${rail}", ports: down }
    pattern: { type: round-robin, per_pair: 32 }
    cable: mpo12-smf
`;

describe('131k-NIC / 2M-link topology scale performance', () => {
  const srv = device({
    id: 'srv-800g',
    name: 'Compute Tray 4x800G',
    category: 'server',
    ports: [
      portGroup({
        id: 'be',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: '2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  const sw = device({
    id: 'sw-800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
    ],
  });
  const lib = library({ devices: [srv, sw] });

  it('lays out an unsplit 131k-device diagram in O(1) (< 25ms)', () => {
    const vScale = parseVirtual(SCALE_131K_2M_YAML);
    const unsplitOpts = { partition: { server: '', t0: '', t1: '', t2: '' }, ports: true };
    layoutDiagram(vScale, unsplitOpts, {}, {});
    const t0 = performance.now();
    const unsplitDiagram = layoutDiagram(vScale, unsplitOpts, {}, {});
    const unsplitMs = performance.now() - t0;
    expect(unsplitDiagram.boxes[0]!.body.devices.map((d) => d.label)).toEqual(['1', '2', '131072']);
    expect(unsplitMs).toBeLessThan(25);
  });

  it('completes end-to-end load & edit recomputation + TopoDiagramView render in < 100ms p50 on a 131k-NIC / 2M-link multi-tier topology', () => {
    const runs = 7;
    const samplesMs: number[] = [];

    for (let i = 0; i < runs; i++) {
      const editedYaml = SCALE_131K_2M_YAML.replace('cluster-131k-2m', `cluster-131k-2m-run-${i}`);
      const start = performance.now();

      const virtual = parseVirtual(editedYaml);
      const hw = topoHardware(lib, virtual);
      const idProblems = deviceIdProblems(virtual);
      const hwProblems = hardwareProblems(lib, virtual, hw);
      const devicesByGroup = Object.fromEntries(
        virtual.groups
          .filter((g) => g.deviceType)
          .map((g) => [g.name, lib.devices.get(g.deviceType)?.name ?? g.deviceType!]),
      );
      const diagram = layoutDiagram(virtual, DEFAULT_OPTIONS, {}, devicesByGroup);
      const bom = estimateTopoBom(lib, virtual, {}, hw);
      const compatCounts = virtual.links.map((l) => compatibleLinkCables(lib, virtual, l, hw).length);
      const svgMarkup = renderToStaticMarkup(
        createElement(TopoDiagramView, {
          topo: virtual,
          diagram,
          view: {},
          onView: () => {},
          onSelect: () => {},
        }),
      );
      const hints = supportedIdVariables(virtual.groups[0]!, virtual);
      const preview = previewGroupIds(virtual.groups[0]!, virtual);

      samplesMs.push(performance.now() - start);

      expect(virtual.groups[0]!.count).toBe(131_072);
      expect(bom.links).toBe(2_097_152);
      expect(virtual.problems).toEqual([]);
      expect(idProblems).toEqual([]);
      expect(hwProblems).toEqual([]);
      expect(bom.cableBom.reduce((s, r) => s + r.qty, 0)).toBe(2_097_152);
      expect(compatCounts.every((n) => n > 0)).toBe(true);
      expect(svgMarkup.length).toBeGreaterThan(100_000);
      expect(hints.length).toBe(11);
      expect(preview).toEqual({
        first: 'dc1-p01-su001-nic01',
        last: 'dc1-p16-su256-nic32',
        count: 131_072,
      });
    }

    const sorted = [...samplesMs].sort((a, b) => a - b);
    const p50Ms = sorted[Math.floor(sorted.length / 2)]!;
    expect(p50Ms).toBeLessThan(100);
  });
});
