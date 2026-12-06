import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../../test/builders';
import { layoutFace, SMALL_PORT, type Box } from './faceplate-layout';

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('layoutFace', () => {
  it('places ports and PSUs inside bounds without overlaps and uses SMALL_PORT for mgmt, console, and outlet roles', () => {
    const representativeDevices = [
      device({
        id: 'gpu-8ru-server',
        category: 'server',
        height: { units: 8 },
        psus: { count: 6, inlet: 'C20', ratedW: 3300 },
        ports: [
          portGroup({ id: 'be', face: 'rear', role: 'data', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 }),
          portGroup({ id: 'fe', face: 'rear', role: 'data', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4 }),
          portGroup({ id: 'ibmgmt', face: 'rear', role: 'data', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 }),
          portGroup({ id: 'bmc', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
          portGroup({ id: 'lom', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 10, lanes: 1 }),
        ],
      }),
      device({
        id: 'gpu-1ru-busbar-tray',
        category: 'server',
        height: { units: 1 },
        psus: undefined,
        ports: [
          portGroup({ id: 'be', face: 'front', role: 'data', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 }),
          portGroup({ id: 'fe', face: 'front', role: 'data', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4 }),
          portGroup({ id: 'bmc', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 1, lanes: 1 }),
          portGroup({ id: 'lom', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
        ],
      }),
      device({
        id: 'switch-dense-2ru',
        category: 'switch',
        height: { units: 2 },
        psus: { count: 4, inlet: 'C20', ratedW: 2000 },
        ports: [
          portGroup({ id: 'osfp', face: 'front', role: 'data', formFactor: 'OSFP', heatSink: 'IHS', count: 64, rows: 2, speedGbps: 800, lanes: 8 }),
          portGroup({ id: 'cpo', face: 'front', role: 'data', formFactor: 'MMC-16', opticalEngine: 'cpo', count: 8, speedGbps: 1600, lanes: 16 }),
          portGroup({ id: 'mgmt', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
          portGroup({ id: 'con', face: 'front', role: 'console', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1 }),
        ],
      }),
      device({
        id: 'pdu-0u-vertical',
        category: 'pdu',
        height: { units: 0 },
        ports: [
          portGroup({ id: 'bank-a-c13', face: 'front', role: 'outlet', formFactor: 'C13', count: 6, bank: 'A', phase: 'L1-L2', breakerA: 20 }),
          portGroup({ id: 'bank-b-c19', face: 'front', role: 'outlet', formFactor: 'C19', count: 4, bank: 'B', phase: 'L2-L3', breakerA: 20 }),
          portGroup({ id: 'mgmt', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
        ],
      }),
      device({
        id: 'power-shelf-3ru',
        category: 'power-shelf',
        height: { units: 3 },
        psus: { count: 6, inlet: 'Busbar', ratedW: 18300, layout: 'row' },
        ports: [
          portGroup({ id: 'bmc', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
          portGroup({ id: 'sync', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 0, lanes: 1 }),
        ],
      }),
      device({
        id: 'pdu-2ru-3ph',
        category: 'pdu',
        height: { units: 2 },
        ports: [
          portGroup({ id: 'bank-a-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'A', phase: 'L1-L2', breakerA: 20 }),
          portGroup({ id: 'bank-b-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'B', phase: 'L2-L3', breakerA: 20 }),
          portGroup({ id: 'bank-c-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'C', phase: 'L3-L1', breakerA: 20 }),
          portGroup({ id: 'mgmt', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
          portGroup({ id: 'sensor', face: 'rear', role: 'console', formFactor: 'RJ45', count: 2, speedGbps: 0, lanes: 1 }),
        ],
      }),
    ];

    for (const dev of representativeDevices) {
      const f0 = layoutFace(dev, 'front');
      const r0 = layoutFace(dev, 'rear');
      const sharedW = Math.max(f0.width, r0.width);

      for (const face of ['front', 'rear'] as const) {
        const layout = layoutFace(dev, face, sharedW);
        const boxes: { tag: string; box: Box }[] = [
          ...layout.ports.map((p) => ({ tag: p.ref, box: p })),
          ...layout.psus.map((p, i) => ({ tag: `psu/${i + 1}`, box: p })),
        ];
        for (const { tag, box } of boxes) {
          expect(box.x, `${dev.id} ${face} ${tag}`).toBeGreaterThanOrEqual(0);
          expect(box.y, `${dev.id} ${face} ${tag}`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.w, `${dev.id} ${face} ${tag}`).toBeLessThanOrEqual(layout.width + 1e-6);
          expect(box.y + box.h, `${dev.id} ${face} ${tag}`).toBeLessThanOrEqual(layout.height + 1e-6);
        }
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            expect(
              boxesOverlap(boxes[i]!.box, boxes[j]!.box),
              `${dev.id} ${face}: ${boxes[i]!.tag} overlaps ${boxes[j]!.tag}`,
            ).toBe(false);
          }
        }
        for (const p of layout.ports) {
          if (p.group.role === 'mgmt' || p.group.role === 'console' || p.group.role === 'outlet') {
            expect({ w: p.w, h: p.h }, `${dev.id} ${p.ref}`).toEqual(SMALL_PORT);
          }
        }
      }
    }
  });
});
