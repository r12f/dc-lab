import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as devicesMod from '../../domain/topo/devices';
import { createGroupIdPreviewer } from '../../domain/topo/devices';
import { topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { parseYaml, type YamlValue } from '../../domain/topo/yaml';
import { device, library, portGroup } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { loadExampleProject } from '../../test/examples';
import { render, selectOptionsOf, setInputValue } from '../../test/ui';
import { canAcceptLinkName, TopoInspector } from './topo-inspector';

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
