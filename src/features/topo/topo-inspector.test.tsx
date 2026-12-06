import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { newOptic } from '../../domain/optics/factory';
import { renamePartition, setGroupField, topoDoc } from '../../domain/topo/edit';
import { topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import type { YamlValue } from '../../domain/topo/yaml';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { selectOptionsOf } from '../../test/ui';
import { canAcceptPartitionKey, compatibleGroupRackDesigns, TopoInspector } from './topo-inspector';

function makeSwitch800() {
  return device({
    id: 'sw-64x800g',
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
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
  });
}

function makeSwitch400() {
  return device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
}

describe('TopoInspector option filtering, incompatibility labels, and partition metadata', () => {
  it('marks incompatible pool optics and link cables after downsizing a group device type', () => {
    const customOptic = {
      ...newOptic('new-optic', 'module'),
      name: 'Acme 800G OSFP DR8',
      formFactor: 'OSFP',
      heatSink: 'IHS' as const,
      speedGbps: 800,
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      powerW: 16,
    };
    const lib = library({
      devices: [makeSwitch800(), makeSwitch400()],
      optics: [customOptic],
    });

    const yaml = `schema: dc-lab/topology@1
name: pod-fabric
device_set_groups:
  t0:   { role: tor,  count: 2, device_type: sw-64x800g, ports: { up:   { ports: osfp{1-64}, optic: new-optic } } }
  leaf: { role: leaf, count: 4, device_type: sw-32x400g, ports: { down: { ports: osfp{1-32}, optic: new-optic }, up: { ports: osfp{33-64}, optic: new-optic } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);

    const leafHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={yaml}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 'leaf' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(leafHtml, 'Pool down optic')[1]).toBe('Acme 800G OSFP DR8 (incompatible)');
    expect(selectOptionsOf(leafHtml, 'Pool up optic')).toEqual(['no optic', 'Acme 800G OSFP DR8 (incompatible)']);

    const linkHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={yaml}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(linkHtml, 'Link cable')).toEqual([
      'no cable',
      'MPO-16F to MPO-16F SMF patch (16F, Type B) (incompatible)',
    ]);
  });

  it('excludes infrastructure/empty rack designs, non-topology device categories, ELSFP lasers, and 0-cage optics', () => {
    const sw = makeSwitch800();
    const srv = device({ id: 'srv-1', name: 'Compute Server', category: 'server' });
    const pp = device({ id: 'pp-1', name: 'Fiber Housing', category: 'patch-panel' });
    const ocs = device({
      id: 'ocs-1',
      name: 'Optical Circuit Switch',
      category: 'ocs',
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 16, speedGbps: 0, lanes: 2 })],
    });
    const cs = device({ id: 'cs-1', name: 'Console Server', category: 'console-server' });
    const pdu = device({ id: 'pdu-v', name: '0U 3-Phase PDU', category: 'pdu' });
    const pduH = device({ id: 'pdu-h', name: '2RU Horizontal PDU', category: 'pdu' });
    const shelf = device({ id: 'ps-1', name: 'Power Shelf', category: 'power-shelf' });
    const cdu = device({ id: 'cdu-1', name: 'In-Row CDU', category: 'cdu' });
    const chiller = device({ id: 'ch-1', name: 'Chiller', category: 'chiller' });
    const filler = device({ id: 'bp-1', name: 'Blanking Panel', category: 'blanking-panel' });

    const cduFrame = rackFrame({ id: 'cdu-frame', name: 'CDU Sidecar', kind: 'cdu' });
    const itFrame = rackFrame({ id: 'it-frame', name: '42RU IT Rack' });
    const customLcOptic = {
      ...newOptic('custom-lc-mod', 'module'),
      name: 'Custom LC Module',
      formFactor: 'LC',
      speedGbps: 0,
      fiberConnector: 'LC',
      powerW: 0,
    };

    const lib = library({
      devices: [sw, srv, pp, ocs, cs, pdu, pduH, shelf, cdu, chiller, filler],
      racks: [cduFrame, itFrame],
      optics: [customLcOptic],
    });

    const cduWithSwitch = rackDesign({
      id: 'cdu-cooling-sidecar',
      name: 'CDU Cooling Sidecar',
      templateId: 'cdu-frame',
      abbr: 'CDU',
      placements: [newPlacement('sw1', 'sw-64x800g', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const emptyItRack = rackDesign({ id: 'empty-it-rack', name: 'Empty IT Rack', templateId: 'it-frame', abbr: 'NET' });
    const pduOnlyItRack = rackDesign({
      id: 'pdu-only-it-rack',
      name: 'PDU-Only IT Rack',
      templateId: 'it-frame',
      abbr: 'PDU',
      placements: [newPlacement('pdu1', 'pdu-h', 'PDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const validTorRack = rackDesign({
      id: 'tor-switch-rack',
      name: 'ToR Switch Rack',
      templateId: 'it-frame',
      abbr: 'TOR',
      placements: [newPlacement('sw1', 'sw-64x800g', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = [cduWithSwitch, emptyItRack, pduOnlyItRack, validTorRack];

    expect(compatibleGroupRackDesigns(lib, designs, undefined).map((x) => [x.design.id, x.count])).toEqual([
      ['tor-switch-rack', 1],
    ]);
    expect(compatibleGroupRackDesigns(lib, designs, 'sw-64x800g').map((x) => [x.design.id, x.count])).toEqual([
      ['tor-switch-rack', 1],
    ]);

    let rackSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['device_type'], 'sw-64x800g');
    rackSrc = setGroupField(rackSrc, 't0', ['rack_design'], 'cdu-cooling-sidecar');
    const vRack = parseVirtual(rackSrc);
    const rackHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={designs}
        source={rackSrc}
        virtual={vRack}
        hardware={topoHardware(lib, vRack)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(rackHtml, 'Rack design')).toEqual([
      'Auto (match from Rack Designer)',
      'CDU Cooling Sidecar (incompatible)',
      'ToR Switch Rack (1 placement)',
    ]);

    const sampleV = parseVirtual(SAMPLE_TOPOLOGY);
    const sampleHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={sampleV}
        hardware={topoHardware(lib, sampleV)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    const catOptions = selectOptionsOf(sampleHtml, 'Device category');
    expect(catOptions).not.toContain('PDU');
    expect(catOptions).not.toContain('PDU (room-level)');
    expect(catOptions).not.toContain('Power Shelf');
    expect(catOptions).not.toContain('CDU');
    expect(catOptions).not.toContain('Chiller');
    expect(catOptions).toContain('Switch');
    expect(catOptions).toContain('Server');
    expect(catOptions).toContain('Patch / Fiber Housing');
    expect(catOptions).toContain('OCS');
    expect(catOptions).toContain('Console Server');

    const devOptions = selectOptionsOf(sampleHtml, 'Device type');
    expect(devOptions.some((o) => o.includes('PDU'))).toBe(false);
    expect(devOptions.some((o) => o.includes('Power Shelf'))).toBe(false);
    expect(selectOptionsOf(sampleHtml, 'Pool down optic')).not.toContain('ELSFP external laser source');

    const oorSrc = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: sw-64x800g
    ports:
      valid_up: etp{1-4}
      oob_extra: etp{65-68}
`;
    const oorV = parseVirtual(oorSrc);
    const oorHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={oorSrc}
        virtual={oorV}
        hardware={topoHardware(lib, oorV)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(oorHtml, 'Pool valid_up optic').length).toBeGreaterThan(1);
    expect(selectOptionsOf(oorHtml, 'Pool oob_extra optic')).toEqual(['no optic']);

    const badPduSrc = `device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: pdu-v
    ports:
      down: { ports: etp{1-4}, optic: osfp-800g-2xdr4-lpo-ihs }
`;
    const badPduV = parseVirtual(badPduSrc);
    const badPduHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={badPduSrc}
        virtual={badPduV}
        hardware={topoHardware(lib, badPduV)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(badPduHtml, 'Device type')[1]).toBe('0U 3-Phase PDU (incompatible)');
    expect(selectOptionsOf(badPduHtml, 'Pool down optic')).toEqual([
      'no optic',
      '800G OSFP 2xDR4 LPO IHS (incompatible)',
    ]);

    const ocsSrc = `device_set_groups:
  ocs_std: { role: ocs, count: 1, device_type: ocs-1, ports: { west: lc{1-4} } }
`;
    const ocsV = parseVirtual(ocsSrc);
    const ocsHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={ocsSrc}
        virtual={ocsV}
        hardware={topoHardware(lib, ocsV)}
        selection={{ kind: 'group', name: 'ocs_std' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(ocsHtml).toContain('aria-label="Pool west optic"');
    expect(ocsHtml).toContain('>no optic</option></select>');
    expect(ocsHtml).not.toContain('Custom LC Module');
  });

  it('validates partition key acceptance, renders renamed partition preview/tokens, and shows uniform vs variable partition sizes', () => {
    const lib = library();

    const src0 = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{set.device.index}');
    const rawT0 = (topoDoc(src0).device_set_groups as Record<string, Record<string, YamlValue>>).t0!;
    const rawParts = rawT0.partitions as YamlValue[];
    expect(canAcceptPartitionKey(rawParts, 0, 'plane')).toBe(false);
    expect(canAcceptPartitionKey(rawParts, 0, 'pod')).toBe(true);
    expect(canAcceptPartitionKey(rawParts, 0, 'scale-unit')).toBe(true);
    expect(canAcceptPartitionKey(rawParts, 0, '123bad')).toBe(false);

    const nextSrc = renamePartition(renamePartition(src0, 't0', 0, 'pod'), 't2', 0, 'pod');
    const v1 = parseVirtual(nextSrc);
    const renamedHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={nextSrc}
        virtual={v1}
        hardware={topoHardware(lib, v1)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(renamedHtml).toContain('aria-label="Partition 1 key"');
    expect(renamedHtml).toContain('value="pod"');
    expect(renamedHtml).toContain('Preview: t0-1-1 … t0-4-1');
    expect(renamedHtml).toContain('{pod}');
    expect(renamedHtml).toContain('{pod.index}');

    const unevenSrc = `device_set_groups:
  t0:
    role: tor
    count: 80
    partitions:
      - { key: pod, sizes: { a: 48, b: 16, c: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`;
    const vUneven = parseVirtual(unevenSrc);
    const unevenHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={unevenSrc}
        virtual={vUneven}
        hardware={topoHardware(lib, vUneven)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(unevenHtml).toMatch(/aria-label="Partition 1 size"[^>]*>—<\/span>/);
    expect(unevenHtml).toMatch(/aria-label="Partition 2 size"[^>]*>—<\/span>/);

    const namedEqualSrc = `device_set_groups:
  t0:
    role: tor
    count: 32
    partitions:
      - { key: pod, sizes: { east: 16, west: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`;
    const vNamedEqual = parseVirtual(namedEqualSrc);
    const namedEqualHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={namedEqualSrc}
        virtual={vNamedEqual}
        hardware={topoHardware(lib, vNamedEqual)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(namedEqualHtml).toMatch(/aria-label="Partition 1 size"[^>]*>—<\/span>/);
    expect(namedEqualHtml).toMatch(/aria-label="Partition 2 size"[^>]*>2<\/span>/);
  });
});
