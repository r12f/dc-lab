import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { newOptic } from '../../domain/optics/factory';
import { renamePartition, setGroupField, topoDoc, deleteGroup, setDcId, setLinkField } from '../../domain/topo/edit';
import { topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { parseYaml, type YamlValue } from '../../domain/topo/yaml';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { render, selectOptionsOf, setInputValue, click, setSelectValue } from '../../test/ui';
import { TopoInspector, canAcceptLinkName, canAcceptPartitionKey, compatibleGroupRackDesigns, formatDcSpecSummary, formatPartitionSizes, insertIdVariable, parsePartitionSizes, resolvePartitionParentSelect, type TopoSelection } from './topo-inspector';
import { act } from 'react';
import * as devicesMod from '../../domain/topo/devices';
import { createGroupIdPreviewer } from '../../domain/topo/devices';
import type { FakeElement } from '../../test/dom';
import { loadExampleProject } from '../../test/examples';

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

const O = 'osfp-800g-2xdr4-ihs';

describe('TopoInspector validation, dropdowns, and O(1) ID format preview', () => {
  it('validates link names with canAcceptLinkName and rejects 0 or duplicate values in GroupPanel and LinkPanel', async () => {
    const parsedDoc = parseYaml(`topo:
  - name: uplink-a
    from: { group: a, ports: p }
    to: { group: b, ports: p }
  - from: { group: a, ports: p }
    to: { group: b, ports: p }
`) as { topo: YamlValue[] };
    expect(canAcceptLinkName(parsedDoc.topo, 0, '')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 0, '   ')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 0, 'uplink-a')).toBe(true);
    expect(canAcceptLinkName(parsedDoc.topo, 0, 'link 2')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'uplink-a')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'link 2')).toBe(true);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'uplink-b')).toBe(true);

    const lib = library();
    let currentSrc = SAMPLE_TOPOLOGY;
    const commits: string[] = [];

    const makeEl = (selection: { kind: 'group'; name: string } | { kind: 'link'; index: number }) => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      return (
        <TopoInspector
          lib={lib}
          source={currentSrc}
          virtual={v}
          hardware={hw}
          selection={selection}
          onSelect={() => {}}
          onSource={(next) => {
            currentSrc = next;
            commits.push(next);
          }}
        />
      );
    };

    const view = await render(makeEl({ kind: 'group', name: 'server' }));
    const findInput = (ariaLabel: string) =>
      view.container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const typeAndBlur = (input: FakeElement, val: string) => {
      act(() => {
        input.focus();
      });
      setInputValue(input, val);
      act(() => {
        input.blur();
      });
    };

    const countInp = findInput('Count');
    const partCountInp = findInput('Partition 1 count');
    expect(countInp.value).toBe('64');
    expect(partCountInp.value).toBe('4');

    typeAndBlur(partCountInp, '0');
    expect(commits).toHaveLength(0);
    expect(partCountInp.value).toBe('4');

    typeAndBlur(countInp, '0');
    expect(commits).toHaveLength(0);
    expect(countInp.value).toBe('64');

    typeAndBlur(partCountInp, '8');
    expect(commits).toHaveLength(1);
    expect(parseVirtual(currentSrc).groups.find((g) => g.name === 'server')?.partitions[0]?.count).toBe(8);

    view.rerender(makeEl({ kind: 'link', index: 0 }));
    const linkNameInp = findInput('Link name');
    const perPairInp = findInput('Links per pair');
    expect(linkNameInp.value).toBe('server-t0');
    expect(perPairInp.value).toBe('1');

    typeAndBlur(linkNameInp, 't0-t1');
    expect(commits).toHaveLength(1);
    expect(linkNameInp.value).toBe('server-t0');

    typeAndBlur(perPairInp, '0');
    expect(commits).toHaveLength(1);
    expect(perPairInp.value).toBe('1');
  });

  it('marks incompatible shuffles in Link cable dropdown and offers only valid patches', () => {
    const sw = device({
      id: 'sw-osfp',
      name: '64x800G OSFP Switch',
      category: 'switch',
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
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
        { id: 'w2', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', opticId: O } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [sw] });
    const yaml = `device_set_groups:
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { up: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
  t1: { role: leaf, count: 4, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const html = renderToStaticMarkup(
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
    expect(selectOptionsOf(html, 'Link cable')).toEqual([
      'no cable',
      '4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) (incompatible)',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);
  });

  it('types 8 characters into Device ID format on 131,072-device server group with 0 buildGroupDevices calls and fast keystrokes', async () => {
    const example = await loadExampleProject();
    const lib = library(example);
    const topoEntry = example.topologies[0];
    const virtual = parseVirtual(topoEntry.source);
    const hardware = topoHardware(lib, virtual);
    const serverGroup = virtual.groups.find((g) => g.name === 'server')!;
    expect(serverGroup.count).toBe(131_072);

    const buildSpy = vi.spyOn(devicesMod, 'buildGroupDevices');
    try {
      const view = await render(
        <TopoInspector
          lib={lib}
          source={topoEntry.source}
          virtual={virtual}
          hardware={hardware}
          selection={{ kind: 'group', name: 'server' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );

      expect(buildSpy).not.toHaveBeenCalled();
      const previewEl = () => view.container.queryAll((el) => el.tagName === 'P' && el.textContent.startsWith('Preview:'))[0];
      expect(previewEl()?.textContent).toBe('Preview: dc1-su001-srv001 … dc1-su512-srv256');

      const inputEl = view.container.queryAll(
        (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Device ID format',
      )[0];
      expect(inputEl).toBeDefined();
      const baseValue = inputEl.value;
      expect(baseValue).toBe('{dc.id}-su{su:3}-srv{set.device.index:3}');

      const suffix = '-gpunode';
      const previewFn = createGroupIdPreviewer(serverGroup, virtual);
      const tPreview0 = performance.now();
      for (let i = 1; i <= suffix.length; i++) previewFn(baseValue + suffix.slice(0, i));
      expect(performance.now() - tPreview0).toBeLessThan(10);

      const batchRunsMs: number[] = [];
      for (let run = 0; run < 5; run++) {
        setInputValue(inputEl, baseValue);
        expect(previewEl()?.textContent).toBe('Preview: dc1-su001-srv001 … dc1-su512-srv256');

        const t0 = performance.now();
        let typed = baseValue;
        for (const ch of suffix) {
          typed += ch;
          setInputValue(inputEl, typed);
        }
        batchRunsMs.push(performance.now() - t0);
        expect(previewEl()?.textContent).toBe('Preview: dc1-su001-srv001-gpunode … dc1-su512-srv256-gpunode');
      }

      expect(buildSpy).not.toHaveBeenCalled();
      const sorted = [...batchRunsMs].sort((a, b) => a - b);
      expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan(250);
    } finally {
      buildSpy.mockRestore();
    }
  });
});

function makeInspectorDevices() {
  const gpu = device({
    id: 'gpu-1u',
    name: '1U GPU Tray',
    category: 'server',
    height: { units: 1 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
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
      { id: 'all-2x400g', name: 'All 2x400G, 2xDR4', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      {
        id: 'mixed',
        name: 'Ports 1-2 2x400G, rest 800G',
        groupDefaults: { osfp: { reach: '2xDR4' } },
        overrides: { 'osfp/1': { mode: '2x400G' }, 'osfp/2': { mode: '2x400G' } },
      },
    ],
  });
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
  return { gpu, swOsfp, swQsfpdd };
}

function blurInput(input: FakeElement): void {
  act(() => {
    input.blur();
  });
}

function commitInput(input: FakeElement, value: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, value);
  blurInput(input);
}

describe('TopoInspector DC spec, GroupPanel, LinkPanel, and Partitions controls', () => {
  it('formats DC spec summaries and lists compatible rack designs including mounted vs unmounted sidepod panels', () => {
    expect(formatDcSpecSummary(undefined)).toBeUndefined();
    expect(formatDcSpecSummary({ id: 'dc-only' })).toBeUndefined();
    expect(formatDcSpecSummary({ coloRows: 4 })).toBeUndefined();
    expect(formatDcSpecSummary({ coloColumns: 8 })).toBeUndefined();
    expect(
      formatDcSpecSummary({
        coloRows: 4,
        coloColumns: 8,
        coloPowerKw: 30000,
        rowBlocks: 4,
        rowsPerBlock: 10,
        tilesPerRow: 40,
      }),
    ).toBe('4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC');
    expect(
      formatDcSpecSummary({
        coloRows: 1,
        coloColumns: 1,
        coloPowerKw: 15000,
        rowBlocks: 1,
        rowsPerBlock: 1,
        tilesPerRow: 1,
      }),
    ).toBe('1 × 1 = 1 colo × 1 row × 1 tile · 15,000 kW per colo · 15,000 kW DC');
    expect(formatDcSpecSummary({ coloRows: 4, coloColumns: 8, coloPowerKw: 30000 })).toBe(
      '4 × 8 = 32 colos · 30,000 kW per colo · 960,000 kW DC',
    );
    expect(formatDcSpecSummary({ coloPowerKw: 30000 })).toBe('30,000 kW per colo');
    expect(formatDcSpecSummary({ coloRows: 4, coloColumns: 8 })).toBe('4 × 8 = 32 colos');
    expect(formatDcSpecSummary({ rowBlocks: 2, rowsPerBlock: 6, tilesPerRow: 14, rowPowerKw: 250 })).toBe(
      '12 rows × 14 tiles per colo · 3,000 kW per colo',
    );
    expect(formatDcSpecSummary({ rowBlocks: 3, tilesPerRow: 16, rowPowerKw: 180.5 })).toBe(
      '3 row blocks/colo · 16 tiles/row · 180.5 kW/row',
    );

    const { gpu, swOsfp } = makeInspectorDevices();
    const panel = device({
      id: 'spp-2u',
      name: '2RU Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2 },
    });
    const pdu = device({ id: 'pdu-0u', category: 'pdu', height: { units: 0 } });
    const shortRack = rackFrame({
      id: 'short-sidepod-rack',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 100,
          depthMm: 600,
          weightKg: 10,
          faces: 'front',
          accepts: ['sidepod-patch-panel'],
          slots: [{ position: 48, units: 1 }],
        },
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 60,
          depthMm: 600,
          weightKg: 5,
          faces: 'rear',
          accepts: ['pdu'],
          slots: [{ position: 1, units: 48 }],
        },
      ],
    });
    const lib = library({ devices: [gpu, swOsfp, panel, pdu], racks: [shortRack] });

    const sharedRack = rackDesign({
      id: 'colocated-su-rack',
      name: 'Co-located SU Rack',
      templateId: 'network-42ru-600',
      placements: [
        ...Array.from({ length: 16 }, (_, i) =>
          newPlacement(`p-gpu-${i + 1}`, gpu.id, `GPU${i + 1}`, { kind: 'rack', position: i + 1, face: 'front' }),
        ),
        newPlacement('p-tor-1', swOsfp.id, 'T0-1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    });
    const torOnlyRack = rackDesign({
      id: 'tor-2x-rack',
      name: 'Dedicated T0 Rack',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('t1', swOsfp.id, 'T0-1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('t2', swOsfp.id, 'T0-2', { kind: 'rack', position: 22, face: 'front' }),
      ],
    });
    const unmountedSidepod = rackDesign({
      id: 'unmounted-spp',
      name: 'Unmounted Sidepod Rack',
      templateId: shortRack.id,
      placements: [
        newPlacement('on-rails', panel.id, 'SPP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('too-tall', panel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('in-pdu', panel.id, 'SPP3', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const validSidepod = rackDesign({
      id: 'valid-spp',
      name: 'Valid Sidepod Rack',
      templateId: 'network-48ru-600-sidepods',
      placements: [newPlacement('spp1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 })],
    });

    expect(compatibleGroupRackDesigns(lib, [torOnlyRack, sharedRack], gpu.id).map((x) => [x.design.id, x.count])).toEqual([
      ['colocated-su-rack', 16],
    ]);
    expect(compatibleGroupRackDesigns(lib, [torOnlyRack, sharedRack], swOsfp.id).map((x) => [x.design.id, x.count])).toEqual([
      ['colocated-su-rack', 1],
      ['tor-2x-rack', 2],
    ]);
    expect(compatibleGroupRackDesigns(lib, [unmountedSidepod, validSidepod], panel.id)).toEqual([
      { design: validSidepod, count: 1 },
    ]);
    expect(compatibleGroupRackDesigns(lib, [unmountedSidepod, validSidepod], undefined)).toEqual([
      { design: validSidepod, count: 1 },
    ]);

    const topoSrc = `schema: dc-lab/topology@1
name: pod-east
device_set_groups:
  server:
    role: server
    count: 32
    device_type: ${gpu.id}
    ports: { nic: be{1-4} }
  t0:
    role: tor
    count: 4
    device_type: ${swOsfp.id}
    ports: { down: osfp{1-32} }
`;
    const allDesigns = [torOnlyRack, sharedRack];
    const v = parseVirtual(topoSrc);
    const groupHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={allDesigns}
        source={topoSrc}
        virtual={v}
        hardware={topoHardware(lib, v)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(groupHtml).toContain('<h3>Device set group</h3>');
    expect(groupHtml).toContain('aria-label="Deselect"');
    expect(groupHtml).not.toContain('<h3>DC spec</h3>');
    expect(groupHtml).toContain('>Auto (match from Rack Designer)</option>');
    expect(groupHtml).toContain('>Co-located SU Rack (1 placement)</option>');
    expect(groupHtml).toContain('>Dedicated T0 Rack (2 placements)</option>');

    const rackFieldIdx = groupHtml.indexOf('aria-label="Rack design"');
    const rowPosFieldIdx = groupHtml.indexOf('aria-label="Row position"');
    const partIdx = groupHtml.indexOf('<h3>Partitions</h3>');
    expect(rackFieldIdx).toBeGreaterThan(-1);
    expect(rowPosFieldIdx).toBeGreaterThan(rackFieldIdx);
    expect(partIdx).toBeGreaterThan(rowPosFieldIdx);
    expect(groupHtml).toMatch(/<option value="" selected="">Middle of row — downlink shortest \(default\)<\/option>/);
    expect(groupHtml).toContain('<option value="ends">Row ends — uplink / aisle shortest</option>');
    expect(groupHtml).not.toContain('invalid —');

    const centerSrc = setGroupField(topoSrc, 't0', ['row_position'], 'center');
    const centerV = parseVirtual(centerSrc);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={centerSrc}
          virtual={centerV}
          hardware={topoHardware(lib, centerV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toMatch(/<option value="center" selected="">Middle of row — downlink shortest \(center\)<\/option>/);

    const endsSrc = setGroupField(topoSrc, 't0', ['row_position'], 'ends');
    const endsV = parseVirtual(endsSrc);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={endsSrc}
          virtual={endsV}
          hardware={topoHardware(lib, endsV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toMatch(/<option value="ends" selected="">Row ends — uplink \/ aisle shortest<\/option>/);

    const invalidRowSrc = topoSrc.replace('    role: tor\n', '    role: tor\n    row_position: middle\n');
    const invalidRowV = parseVirtual(invalidRowSrc);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={allDesigns}
          source={invalidRowSrc}
          virtual={invalidRowV}
          hardware={topoHardware(lib, invalidRowV)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toMatch(/<option value="middle" selected="">middle \(invalid — must be center or ends\)<\/option>/);

    const incompatibleSrc = setGroupField(topoSrc, 'server', ['rack_design'], 'tor-2x-rack');
    const incompatibleV = parseVirtual(incompatibleSrc);
    const incompatibleHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={allDesigns}
        source={incompatibleSrc}
        virtual={incompatibleV}
        hardware={topoHardware(lib, incompatibleV)}
        selection={{ kind: 'group', name: 'server' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(incompatibleHtml).toContain('>Dedicated T0 Rack (incompatible)</option>');
    expect(incompatibleHtml).toContain('>Co-located SU Rack (16 placements)</option>');
  });

  it('switches between DC spec, GroupPanel, and LinkPanel, commits DC and Row position edits, and returns to DC spec on Deselect, Escape, or stale selection', async () => {
    const { gpu, swOsfp } = makeInspectorDevices();
    const lib = library({ devices: [gpu, swOsfp] });

    let liveSource = `# Cluster header comment
schema: dc-lab/topology@1
name: pod-east

device_set_groups:
  server:
    role: server         # compute nodes
    count: 32
    partitions:
      - { key: su, count: 2 }
    device_type: ${gpu.id}
    ports:
      nic: { ports: "be{1-4}", optic: osfp-800g-dr8 }
  t0:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo16-smf
`;
    let liveSel: TopoSelection | undefined = undefined;

    const makeEl = () => {
      const v = parseVirtual(liveSource, 'fallback-topo-id');
      return (
        <TopoInspector
          lib={lib}
          topoId="fallback-topo-id"
          source={liveSource}
          virtual={v}
          hardware={topoHardware(lib, v)}
          selection={liveSel}
          onSelect={(next) => {
            liveSel = next;
          }}
          onSource={(next) => {
            liveSource = next;
          }}
        />
      );
    };

    const { doc, container, rerender } = await render(makeEl());
    const sync = () => rerender(makeEl());

    const byAria = (aria: string) => container.queryAll((el) => el.getAttribute('aria-label') === aria)[0]!;

    expect(container.textContent).toContain('DC spec');
    expect(byAria('DC id').getAttribute('placeholder')).toBe('fallback-topo-id');

    const commitDc = (aria: string, nextVal: string) => {
      commitInput(byAria(aria), nextVal);
      sync();
    };

    commitDc('Row blocks', '4');
    commitDc('Rows / block', '10');
    commitDc('Tiles / row', '40');
    commitDc('Row power (kW)', '750');
    commitDc('Colo power (kW)', '30000');
    commitDc('Colo columns', '8');
    commitDc('DC id', 'dc-south-1');
    commitDc('Colo rows', '4');

    expect(liveSource.slice(liveSource.indexOf('dc:'), liveSource.indexOf('device_set_groups:'))).toBe(
      `dc:\n  id: dc-south-1\n  colo_rows: 4\n  colo_columns: 8\n  colo_power_kw: 30000\n  row_blocks: 4\n  rows_per_block: 10\n  tiles_per_row: 40\n  row_power_kw: 750\n`,
    );
    expect(byAria('DC summary').textContent).toBe(
      '4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC',
    );

    commitDc('Colo rows', '0');
    commitDc('Colo columns', '1.5');
    commitDc('Colo power (kW)', '-10');
    expect(byAria('Colo rows').value).toBe('4');
    expect(byAria('Colo columns').value).toBe('8');
    expect(byAria('Colo power (kW)').value).toBe('30000');

    commitDc('Colo rows', '');
    expect(parseVirtual(liveSource).problems.map((p) => p.message)).toEqual([
      'dc.colo_rows and dc.colo_columns go together',
    ]);
    commitDc('Colo columns', '   ');
    expect(parseVirtual(liveSource).problems).toEqual([]);
    commitDc('Colo power (kW)', '   ');
    expect(byAria('DC summary').textContent).toBe('40 rows × 40 tiles per colo · 30,000 kW per colo');

    const beforeGroupEdits = liveSource;
    liveSel = { kind: 'group', name: 'server' };
    sync();
    expect(container.textContent).toContain('Device set group');
    expect(container.textContent).not.toContain('DC spec');

    expect(byAria('Row position').value).toBe('');
    setSelectValue(byAria('Row position'), 'ends');
    sync();
    expect(parseVirtual(liveSource).groups.find((g) => g.name === 'server')?.rowPosition).toBe('ends');
    expect(byAria('Row position').value).toBe('ends');

    liveSource = setGroupField(liveSource, 'server', ['row_position'], 'center');
    sync();
    expect(byAria('Row position').value).toBe('center');
    setSelectValue(byAria('Row position'), '');
    sync();
    expect(liveSource).toBe(beforeGroupEdits);
    expect(byAria('Row position').value).toBe('');

    liveSource = beforeGroupEdits.replace(
      '    role: server         # compute nodes\n',
      '    role: server         # compute nodes\n    row_position: bogus\n',
    );
    sync();
    expect(byAria('Row position').value).toBe('bogus');
    expect(selectOptionsOf(byAria('Row position'))).toContain('bogus (invalid — must be center or ends)');
    setSelectValue(byAria('Row position'), '');
    sync();
    expect(liveSource).toBe(beforeGroupEdits);
    expect(parseVirtual(liveSource).problems).toEqual([]);

    click(byAria('Deselect'));
    sync();
    expect(liveSel).toBeUndefined();
    expect(container.textContent).toContain('DC spec');

    liveSel = { kind: 'link', index: 0 };
    sync();
    expect(container.textContent).toContain('Link');
    expect(container.textContent).not.toContain('DC spec');

    act(() => {
      doc.defaultView.dispatch('keydown', { key: 'Escape' });
    });
    sync();
    expect(liveSel).toBeUndefined();
    expect(container.textContent).toContain('DC spec');

    liveSel = { kind: 'group', name: 't0' };
    sync();
    expect(container.textContent).toContain('Device set group');
    liveSource = deleteGroup(liveSource, 't0');
    sync();
    expect(liveSel).toBeUndefined();
    sync();
    expect(container.textContent).toContain('DC spec');
  });

  it('adds, parents, renames, and clears partitions in topo.left-bottom.partitions while updating derived sizes', async () => {
    const lib = library();
    const initialYaml = `schema: dc-lab/topology@1
name: partition-tree-ui

# Compute & switch tiers
device_set_groups:
  server:
    role: server   # compute tier
    count: 1008
    ports:
      nic: p{1-4}  # NIC pool

  tor:
    role: tor
    count: 56
    ports:
      down: p{1-18}
`;
    let currentSrc = initialYaml;
    const renameEvents: { group: string; from: string; to: string }[] = [];

    const makeEl = () => {
      const v = parseVirtual(currentSrc);
      return (
        <TopoInspector
          lib={lib}
          source={currentSrc}
          virtual={v}
          hardware={topoHardware(lib, v)}
          selection={{ kind: 'group', name: 'server' }}
          onSelect={() => {}}
          onSource={(next) => {
            currentSrc = next;
          }}
          onPartitionRename={(group, from, to) => renameEvents.push({ group, from, to })}
        />
      );
    };

    const { container, rerender } = await render(makeEl());
    const sync = () => rerender(makeEl());
    const byTagAria = (tag: string, aria: string) =>
      container.queryAll((el) => el.tagName === tag && el.getAttribute('aria-label') === aria)[0]!;

    click(byTagAria('BUTTON', 'Add partition'));
    sync();
    expect(currentSrc).toContain('    partitions:\n      - { key: part1, count: 1 }\n    ports:\n');
    expect(byTagAria('SELECT', 'Partition 1 parent').value).toBe('');
    expect(selectOptionsOf(byTagAria('SELECT', 'Partition 1 parent'))).toEqual(['— (whole group)']);
    expect(byTagAria('SELECT', 'Partition 1 split').value).toBe('count');
    expect(byTagAria('SPAN', 'Partition 1 size').textContent).toBe('1008');

    commitInput(byTagAria('INPUT', 'Partition 1 key'), 'su');
    sync();
    commitInput(byTagAria('INPUT', 'Partition 1 count'), '4');
    sync();
    expect(byTagAria('SPAN', 'Partition 1 size').textContent).toBe('252');

    click(byTagAria('BUTTON', 'Add partition'));
    sync();
    commitInput(byTagAria('INPUT', 'Partition 2 key'), 'rack');
    sync();
    commitInput(byTagAria('INPUT', 'Partition 2 count'), '14');
    sync();

    expect(selectOptionsOf(byTagAria('SELECT', 'Partition 1 parent'))).toEqual(['— (whole group)']);
    expect(selectOptionsOf(byTagAria('SELECT', 'Partition 2 parent'))).toEqual(['— (whole group)', 'su']);
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('72');

    setSelectValue(byTagAria('SELECT', 'Partition 2 parent'), 'su');
    sync();
    expect(currentSrc).toContain('      - { key: su, count: 4 }\n      - { key: rack, count: 14, per: su }\n');
    expect(byTagAria('SELECT', 'Partition 2 parent').value).toBe('su');
    expect(byTagAria('SPAN', 'Partition 1 size').textContent).toBe('252');
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('18');
    expect(parseVirtual(currentSrc).problems).toEqual([]);

    commitInput(byTagAria('INPUT', 'Partition 1 key'), 'pod');
    sync();
    expect(currentSrc).toContain('      - { key: pod, count: 4 }\n      - { key: rack, count: 14, per: pod }\n');
    expect(currentSrc).not.toContain('[pod]');
    expect(byTagAria('SELECT', 'Partition 2 parent').value).toBe('pod');
    expect(selectOptionsOf(byTagAria('SELECT', 'Partition 2 parent'))).toEqual(['— (whole group)', 'pod']);
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('18');
    expect(renameEvents).toContainEqual({ group: 'server', from: 'su', to: 'pod' });

    commitInput(byTagAria('INPUT', 'Partition 1 key'), 'su');
    sync();
    setSelectValue(byTagAria('SELECT', 'Partition 2 parent'), '');
    sync();
    expect(currentSrc).toContain('      - { key: su, count: 4 }\n      - { key: rack, count: 14 }\n');
    expect(currentSrc).not.toContain('per:');
    expect(byTagAria('SELECT', 'Partition 2 parent').value).toBe('');
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('72');

    expect(currentSrc).toContain('    role: server   # compute tier');
    expect(currentSrc).toContain('      nic: p{1-4}  # NIC pool');
    expect(currentSrc.slice(currentSrc.indexOf('  tor:'))).toBe(initialYaml.slice(initialYaml.indexOf('  tor:')));
  });

  it('toggles Equal <-> Uneven partition split, round-trips sizes, rejects invalid drafts, and displays invalid per options', async () => {
    const lib = library();
    expect(parsePartitionSizes('1-3,7: 54, east: 54')).toEqual([
      ['1-3,7', 54],
      ['east', 54],
    ]);
    expect(formatPartitionSizes(parsePartitionSizes('"1-511": 252, "512": 126')!)).toBe('1-511: 252, 512: 126');
    expect(
      resolvePartitionParentSelect(
        [
          { key: 'su', count: 2 },
          { key: 'plane', count: 4, per: ['su'] },
        ],
        1,
      ),
    ).toEqual({ value: 'su', keysAbove: ['su'] });

    const scaleYaml = `schema: dc-lab/topology@1
name: scale-129k
device_set_groups:
  server:
    role: server
    count: 129024
    partitions:
      - { key: su, count: 512 }   # scale units
      - { key: rack, count: 14, per: su }   # racks per su
    ports:
      nic: p{1-8}
`;
    let currentSrc = scaleYaml;
    const makeEl = () => {
      const v = parseVirtual(currentSrc);
      return (
        <TopoInspector
          lib={lib}
          source={currentSrc}
          virtual={v}
          hardware={topoHardware(lib, v)}
          selection={{ kind: 'group', name: 'server' }}
          onSelect={() => {}}
          onSource={(next) => {
            currentSrc = next;
          }}
        />
      );
    };

    const { container, rerender } = await render(makeEl());
    const sync = () => rerender(makeEl());
    const byTagAria = (tag: string, aria: string) =>
      container.queryAll((el) => el.tagName === tag && el.getAttribute('aria-label') === aria)[0]!;

    expect(byTagAria('SELECT', 'Partition 1 split').value).toBe('count');
    expect(selectOptionsOf(byTagAria('SELECT', 'Partition 1 split'))).toEqual(['Equal (count)', 'Uneven (sizes)']);
    expect(byTagAria('SPAN', 'Partition 1 size').textContent).toBe('252');
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('18');

    setSelectValue(byTagAria('SELECT', 'Partition 1 split'), 'sizes');
    sync();
    expect(currentSrc).toContain('      - { key: su, sizes: { "1-512": 252 } }   # scale units\n');
    expect(byTagAria('SELECT', 'Partition 1 split').value).toBe('sizes');
    expect(byTagAria('INPUT', 'Partition 1 sizes').value).toBe('1-512: 252');
    expect(byTagAria('SPAN', 'Partition 1 size').textContent).toBe('—');
    expect(byTagAria('SPAN', 'Partition 2 size').textContent).toBe('18');
    expect(parseVirtual(currentSrc).problems).toEqual([]);

    setSelectValue(byTagAria('SELECT', 'Partition 1 split'), 'count');
    sync();
    expect(currentSrc).toBe(scaleYaml);

    setSelectValue(byTagAria('SELECT', 'Partition 2 split'), 'sizes');
    sync();
    expect(currentSrc).toContain('      - { key: rack, sizes: { "1-14": 18 }, per: su }   # racks per su\n');
    expect(byTagAria('INPUT', 'Partition 2 sizes').value).toBe('1-14: 18');
    setSelectValue(byTagAria('SELECT', 'Partition 2 split'), 'count');
    sync();
    expect(currentSrc).toBe(scaleYaml);

    setSelectValue(byTagAria('SELECT', 'Partition 1 split'), 'sizes');
    sync();
    commitInput(byTagAria('INPUT', 'Partition 1 sizes'), '1-511: 252, 512: 126');
    sync();
    expect(currentSrc).toContain('      - { key: su, sizes: { "1-511": 252, "512": 126 } }   # scale units\n');
    expect(byTagAria('INPUT', 'Partition 1 sizes').value).toBe('1-511: 252, 512: 126');

    const beforeInvalid = currentSrc;
    for (const bad of ['', '   ', 'garbage', '5-3: 10', '1-3: 10, 2-4: 10', '1-: 10', '1: 0', '1: -5', '1: 10,', '1: 10, 1: 20']) {
      commitInput(byTagAria('INPUT', 'Partition 1 sizes'), bad);
      expect(currentSrc).toBe(beforeInvalid);
      expect(byTagAria('INPUT', 'Partition 1 sizes').value).toBe('1-511: 252, 512: 126');
    }

    setSelectValue(byTagAria('SELECT', 'Partition 1 split'), 'count');
    sync();
    expect(byTagAria('INPUT', 'Partition 1 count').value).toBe('512');
    expect(currentSrc).toContain('      - { key: su, count: 512 }   # scale units\n');
    expect(currentSrc).not.toContain('sizes:');

    const invalidPerYaml = `schema: dc-lab/topology@1
name: invalid-per-cases
device_set_groups:
  g_bad:
    role: tor
    count: 24
    partitions:
      - { key: plane, count: 4, per: su }
      - { key: su, count: 2 }
      - { key: pod, count: 3, per: missing }
      - { key: rack, count: 2, per: [plane, su] }
      - { key: self_k, count: 2, per: self_k }
      - { key: empty_k, count: 2, per: "" }
    ports:
      p: e1
`;
    const vBad = parseVirtual(invalidPerYaml);
    expect(vBad.problems.length).toBeGreaterThanOrEqual(5);
    const badPerHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={invalidPerYaml}
        virtual={vBad}
        hardware={topoHardware(lib, vBad)}
        selection={{ kind: 'group', name: 'g_bad' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(badPerHtml).toMatch(/<option value="su" selected="">su \(invalid — must be written above\)<\/option>/);
    expect(badPerHtml).toMatch(/<option value="missing" selected="">missing \(invalid — not a partition key\)<\/option>/);
    expect(badPerHtml).toMatch(/<option value="\[plane, su\]" selected="">\[plane, su\] \(invalid — takes one parent key\)<\/option>/);
    expect(badPerHtml).toMatch(/<option value="self_k" selected="">self_k \(invalid — forms a cycle\)<\/option>/);
    expect(badPerHtml).toContain('&quot;&quot; (invalid — empty parent)');
  });

  it('renders Device ID format, variable hint chips, preview, and keeps GroupPanel mounted for malformed brace formats', () => {
    const lib = library();
    let src = setDcId(SAMPLE_TOPOLOGY, 'us-west-1');
    let v = parseVirtual(src);

    const initialHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={src}
        virtual={v}
        hardware={topoHardware(lib, v)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(initialHtml).toContain('aria-label="Device ID format"');
    expect(initialHtml).toContain('placeholder="{group.id}-{device.index}"');
    expect(initialHtml).toContain('Preview: t0-1 … t0-32');

    for (const token of [
      '{dc.id}',
      '{topology.id}',
      '{group.id}',
      '{group.role}',
      '{device.index}',
      '{set.index}',
      '{set.device.index}',
      '{su}',
      '{su.index}',
      '{plane}',
      '{plane.index}',
      '{set.index:3}',
    ]) {
      expect(initialHtml).toContain(`>${token}</button>`);
    }

    let fmt = '';
    for (const part of ['{dc.id}', '-', '{group.role}', '-su', '{su}', '-p', '{plane}', '-', '{set.device.index:2}']) {
      fmt = insertIdVariable(fmt, part);
    }
    expect(fmt).toBe('{dc.id}-{group.role}-su{su}-p{plane}-{set.device.index:2}');

    src = setGroupField(src, 't0', ['id_format'], fmt);
    v = parseVirtual(src);
    expect(v.problems).toEqual([]);
    expect(v.groups.find((g) => g.name === 't0')?.idFormat).toBe(fmt);

    const updatedHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={src}
        virtual={v}
        hardware={topoHardware(lib, v)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(updatedHtml).toContain(`value="${fmt}"`);
    expect(updatedHtml).toContain('Preview: us-west-1-tor-su1-p1-01 … us-west-1-tor-su4-p8-01');

    const clearedSrc = setGroupField(src, 't0', ['id_format'], undefined);
    expect(parseVirtual(clearedSrc).groups.find((g) => g.name === 't0')?.idFormat).toBeUndefined();

    for (const malformed of ['tor-{device.index', 'tor-device.index}', 't0-{{set.index:3}', "pod's-{device.index}"]) {
      const malformedSrc = setGroupField(setDcId(SAMPLE_TOPOLOGY, "dc's-{1"), 't0', ['id_format'], malformed);
      const parsed = parseVirtual(malformedSrc);
      expect(parsed.problems).toEqual([]);
      expect(parsed.dc).toEqual({ id: "dc's-{1" });
      expect(parsed.groups.find((g) => g.name === 't0')?.idFormat).toBe(malformed);

      const inspectorHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={malformedSrc}
          virtual={parsed}
          hardware={topoHardware(lib, parsed)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(inspectorHtml).toContain('aria-label="Device ID format"');
    }
  });

  it('filters LinkPanel cables and shared-cage Pool optics (including conflict/incompatible/unknown fallbacks) and uses full-width .topo-insp-gear CSS', async () => {
    const { swOsfp, swQsfpdd } = makeInspectorDevices();
    const lib = library({ devices: [swOsfp, swQsfpdd] });

    const baseSrc = `schema: dc-lab/topology@1
name: link-cable-ui
device_set_groups:
  leaf:
    role: leaf
    count: 2
    device_type: ${swOsfp.id}
    ports:
      up: { ports: "osfp{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
      raw: osfp{3-4}
  spine:
    role: spine
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
      raw: osfp{3-4}
topo:
  - { name: opt-link, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: dac-link, from: { group: leaf, ports: raw }, to: { group: spine, ports: raw }, pattern: { type: mesh, per_pair: 1 } }
`;
    const v0 = parseVirtual(baseSrc);
    const dacHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={baseSrc}
        virtual={v0}
        hardware={topoHardware(lib, v0)}
        selection={{ kind: 'link', index: 1 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(dacHtml).toContain('aria-label="Link cable"');
    expect(dacHtml).toMatch(/<option value=""[^>]*>no cable<\/option>/);
    expect(dacHtml).toContain('<option value="aec-800g">800G OSFP AEC</option>');
    expect(dacHtml).toContain('<option value="dac-800g">800G OSFP DAC</option>');
    expect(dacHtml).not.toContain('value="lc-smf"');

    const withCableSrc = setLinkField(baseSrc, 0, ['cable'], 'mpo12-smf');
    expect(parseVirtual(withCableSrc).links[0]!.cable).toBe('mpo12-smf');

    const incompatSrc = setLinkField(baseSrc, 0, ['cable'], 'lc-smf');
    const vIncompat = parseVirtual(incompatSrc);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={incompatSrc}
          virtual={vIncompat}
          hardware={topoHardware(lib, vIncompat)}
          selection={{ kind: 'link', index: 0 }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toContain(`${lib.cableMedia.get('lc-smf')!.name} (incompatible)`);

    const unknownSrc = setLinkField(baseSrc, 0, ['cable'], 'missing-cable-id');
    const vUnknown = parseVirtual(unknownSrc);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={unknownSrc}
          virtual={vUnknown}
          hardware={topoHardware(lib, vUnknown)}
          selection={{ kind: 'link', index: 0 }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toContain('missing-cable-id (unknown)');

    const stripedYaml = `device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: p1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up:
        ports: etp{1-4}b
        optic: osfp-800g-2xdr4-ihs
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
`;
    const vStr = parseVirtual(stripedYaml);
    const hwStr = topoHardware(lib, vStr);
    const t0InspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={stripedYaml}
        virtual={vStr}
        hardware={hwStr}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(t0InspHtml, 'Pool down optic')).toEqual(['no optic', '800G OSFP 2xDR4+ IHS']);
    expect(selectOptionsOf(t0InspHtml, 'Pool up optic')).toEqual([
      'no optic',
      '800G OSFP 2xDR4 LPO IHS',
      '800G OSFP 2xDR4+ IHS',
      '800G OSFP 2xFR4 IHS',
      '800G OSFP 2xLR4 IHS',
      '800G OSFP 2xLR4-6 IHS',
      '800G OSFP 2xSR4 IHS',
    ]);

    const reversedYaml = stripedYaml.replace(
      '      down: etp{1-4}a\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs',
      '      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs\n      down: etp{1-4}a',
    );
    const vRev = parseVirtual(reversedYaml);
    const t0RevHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={reversedYaml}
        virtual={vRev}
        hardware={topoHardware(lib, vRev)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(t0RevHtml, 'Pool down optic')).toEqual(selectOptionsOf(t0InspHtml, 'Pool down optic'));
    expect(selectOptionsOf(t0RevHtml, 'Pool up optic')).toEqual(selectOptionsOf(t0InspHtml, 'Pool up optic'));

    const link0Html = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={stripedYaml}
        virtual={vStr}
        hardware={hwStr}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(link0Html, 'Link cable')).toEqual([
      'no cable',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);

    const conflictYaml = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
`;
    const vConf = parseVirtual(conflictYaml);
    const confHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={conflictYaml}
        virtual={vConf}
        hardware={topoHardware(lib, vConf)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(confHtml, 'Pool up optic')).toEqual([
      'no optic',
      '800G OSFP 2xFR4 IHS (incompatible)',
      '800G OSFP 2xDR4+ IHS',
    ]);

    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const appCss = await fsMod.readFile(new URL('../../styles/app.css', import.meta.url), 'utf8');
    const gearRule = /\.topo-insp-gear\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    const gearSelectRule = /\.topo-insp-gear\s+select\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    expect(gearRule).toContain('grid-column: 1 / -1');
    expect(gearRule).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(gearRule).not.toContain('minmax(0, 1fr) minmax(0, 1fr)');
    expect(gearSelectRule).toContain('width: 100%');
  });
});
