import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { estimateTopoBom } from './bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from './connections';
import { topoHardware } from './hardware';
import { parseVirtual } from './virtual';

function makeSwitchLib() {
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
  const swOsfp = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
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
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
    ],
  });
  return { swQsfpdd, swOsfp, lib: library({ devices: [swQsfpdd, swOsfp] }) };
}

describe('expandTopoConnections and streamTopoConnectionsCsv with shared-cage optics', () => {
  it('propagates inherited shared-cage optics and cables identically across expand and streamed CSV', () => {
    const { swQsfpdd, swOsfp, lib } = makeSwitchLib();
    const yaml = `schema: dc-lab/topology@1
name: shared-conns
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: p1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "p{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(
      conns.slice(0, 8).every(
        (c) =>
          c.toOpticId === 'osfp-800g-2xdr4-ihs' &&
          c.toOpticName === '800G OSFP 2xDR4+ IHS' &&
          c.cableId === 'mpo12-smf' &&
          c.cableInstanceId.startsWith('server-t0-'),
      ),
    ).toBe(true);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, cablePnByLink));
  });

  it('omits conflicting shared-cage optics and incompatible cables in expanded rows and streamed CSV', () => {
    const { swQsfpdd, swOsfp, lib } = makeSwitchLib();
    const yaml = `schema: dc-lab/topology@1
name: conflict-conns
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(conns.slice(0, 8).every((c) => c.toOpticId === 'osfp-800g-2xdr4-ihs' && c.cableId === 'mpo12-smf')).toBe(true);
    expect(
      conns.slice(8).every(
        (c) =>
          c.fromDevicePort.startsWith('osfp/') &&
          c.fromOpticId === '' &&
          c.fromOpticName === '' &&
          c.toOpticId === 'qsfpdd-400g-fr4' &&
          c.speedGbps === 400 &&
          c.cableInstanceId === '' &&
          c.cableId === '' &&
          c.cableName === '',
      ),
    ).toBe(true);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, cablePnByLink));
  });
});
