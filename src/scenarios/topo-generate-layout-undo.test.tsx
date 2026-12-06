import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newPlacement } from '../domain/design/placement';
import { assignTiles } from '../domain/layout/assign';
import { newColo, newLayout, newRow } from '../domain/layout/factory';
import type { Topology } from '../domain/topo/virtual';
import { useTraces } from '../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';
import { cleanup, clickButton, findButtonByText, renderModule, setCheckbox, setInputValue } from '../test/ui';

afterEach(() => {
  cleanup();
  useTraces.getState().clear();
});

const FABRIC_YAML = [
  'schema: dc-lab/topology@1',
  'name: New topology',
  '',
  'dc:',
  '  colo_rows: 1',
  '  colo_columns: 2',
  '  colo_power_kw: 35',
  '',
  'device_set_groups:',
  '  t0:',
  '    role: tor',
  '    count: 32',
  '    device_type: sw-osfp',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '    ports:',
  '      up: osfp{1-4}',
  '  t1:',
  '    role: spine',
  '    count: 8',
  '    device_type: sw-osfp',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '    ports:',
  '      down: osfp{1-16}',
  '',
  'topo:',
  '  - name: t0-t1',
  '    from: { group: t0, key: "${su}", ports: up }',
  '    to:   { group: t1, key: "${su}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
].join('\n');

describe('DC Layout Undo and Redo after Topo Builder Generate Layout and Replace Layout', () => {
  const frame = rackFrame({ id: 'rack-42', kind: 'network', units: 42 });
  const osfpSwitch = device({
    id: 'sw-osfp',
    power: { typicalW: 1600, maxW: 2800 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
  });
  const switchRack = rackDesign({
    id: 'acme-switch-rack',
    name: 'Acme Switch Rack',
    abbr: 'SW',
    templateId: frame.id,
    placements: [newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
  });

  it('undoes and redoes Generate Layout + YAML write-back as one atomic step via DC Layout Undo and Ctrl+Z / Ctrl+Y', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { App } = await import('../app/app');
    const topo: Topology = { id: 'topology', source: FABRIC_YAML };
    const savedBaseline = project({
      name: 'Fabric Project',
      devices: [osfpSwitch],
      racks: [frame],
      rackDesigns: [switchRack],
      topologies: [topo],
    });
    const view = await renderModule(<App />, {
      project: savedBaseline,
      tab: 'topo',
      selected: { topo: topo.id },
    });
    const { doc, container } = view;
    const win = doc.defaultView;

    try {
      act(() => {
        view.getState().bindFile(undefined, view.getState().project);
      });

      clickButton(container, 'Generate Layout');
      const writeBackCb = container.querySelector('[aria-label="Write back device_labels"]');
      expect(writeBackCb?.checked).toBe(true);

      clickButton(container, 'Generate');

      expect(view.getState().tab).toBe('layout');
      expect(view.getState().project.layouts).toHaveLength(1);
      expect(view.getState().project.layouts[0]!.assignments).toHaveLength(40);
      expect(view.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      const generatedYaml = view.getState().project.topologies[0]!.source;
      expect(generatedYaml).toContain('colo_power_kw: 35');
      expect(generatedYaml).not.toContain('colos:');
      expect(generatedYaml).toContain('device_labels:');
      expect(generatedYaml).toContain('mapping:');
      expect(container.textContent).toContain('40 racks');
      expect(findButtonByText(container, 'Undo')?.disabled).toBe(false);

      clickButton(container, 'Undo');

      expect(view.getState().project.layouts).toHaveLength(0);
      expect(view.getState().selected.layout).toBeUndefined();
      expect(view.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);
      expect(view.getState().project).toBe(view.getState().savedProject);
      expect(container.textContent).toContain('Select or create a DC layout.');
      expect(container.textContent).not.toContain('40 racks');

      clickButton(container, 'Topo Builder');
      const yamlEditor = container.querySelector('[aria-label="Topology source (YAML)"]');
      expect(yamlEditor?.value).toBe(FABRIC_YAML);

      clickButton(container, 'DC Layout');
      expect(container.textContent).toContain('Select or create a DC layout.');
      act(() => {
        win.dispatch('keydown', { key: 'y', ctrlKey: true });
      });
      expect(view.getState().project.layouts).toHaveLength(1);
      expect(view.getState().selected.layout).toBe(view.getState().project.layouts[0]!.id);
      expect(view.getState().project.layouts[0]!.assignments).toHaveLength(40);
      expect(view.getState().project.topologies[0]!.source).toBe(generatedYaml);
      expect(container.textContent).toContain('40 racks');

      act(() => {
        win.dispatch('keydown', { key: 'z', ctrlKey: true });
      });
      expect(view.getState().project.layouts).toHaveLength(0);
      expect(view.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);

      act(() => {
        win.dispatch('keydown', { key: 'Z', ctrlKey: true, shiftKey: true });
      });
      expect(view.getState().project.layouts).toHaveLength(1);
      expect(view.getState().project.topologies[0]!.source).toBe(generatedYaml);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      errSpy.mockRestore();
    }
  });

  it('undoes Replace Layout, write-back-disabled generation, and multi-layout generation in a single step', async () => {
    const { App } = await import('../app/app');
    const lib = library({ devices: [osfpSwitch], racks: [frame] });
    const designs = (id: string) => (id === switchRack.id ? switchRack : undefined);

    const otherLayout = newLayout('east-hall', 'Existing East Hall');
    let existingTarget = {
      ...newLayout('new-topology', 'New topology'),
      colos: [
        {
          ...newColo('colo-1', 'C01', 0, 0),
          rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
          sequence: ['r1'],
        },
      ],
    };
    existingTarget = assignTiles(
      lib,
      designs,
      existingTarget,
      [
        { rowId: 'r1', tile: 0 },
        { rowId: 'r1', tile: 2 },
      ],
      switchRack.id,
    ).layout;

    const topo: Topology = { id: 'topology', source: FABRIC_YAML };
    const view = await renderModule(<App />, {
      project: project({
        name: 'Replace Project',
        devices: [osfpSwitch],
        racks: [frame],
        rackDesigns: [switchRack],
        layouts: [otherLayout, existingTarget],
        topologies: [topo],
      }),
      tab: 'topo',
      selected: { topo: topo.id },
    });
    const { doc, container } = view;
    const win = doc.defaultView;

    try {
      clickButton(container, 'Generate Layout');
      setCheckbox(container.querySelector('[aria-label="Confirm overwrite existing layout"]')!, true);
      clickButton(container, 'Replace Layout');

      expect(view.getState().tab).toBe('layout');
      expect(view.getState().selected.layout).toBe('new-topology');
      expect(view.getState().project.layouts.find((l) => l.id === 'new-topology')!.assignments).toHaveLength(40);
      expect(view.getState().project.topologies[0]!.source).toContain('device_labels:');

      clickButton(container, 'Undo');
      const restored = view.getState().project.layouts.find((l) => l.id === 'new-topology')!;
      expect(restored.assignments).toHaveLength(2);
      expect(restored.colos).toHaveLength(1);
      expect(view.getState().selected.layout).toBe('new-topology');
      expect(view.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);
      expect(container.textContent).toContain('2 racks');
      expect(findButtonByText(container, 'Undo')?.disabled).toBe(true);

      clickButton(container, 'Topo Builder');
      clickButton(container, 'Generate Layout');
      setInputValue(container.querySelector('[aria-label="Layout name"]')!, 'West Pod');
      setCheckbox(container.querySelector('[aria-label="Write back device_labels"]')!, false);
      clickButton(container, 'Generate');

      expect(view.getState().project.layouts).toHaveLength(3);
      const westPodId = view.getState().selected.layout!;
      expect(view.getState().project.layouts.find((l) => l.id === westPodId)?.name).toBe('West Pod');
      expect(view.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);

      clickButton(container, 'Undo');
      expect(view.getState().project.layouts).toHaveLength(2);
      expect(view.getState().project.layouts.some((l) => l.id === westPodId)).toBe(false);
      expect(findButtonByText(container, 'Undo')?.disabled).toBe(true);

      act(() => {
        win.dispatch('keydown', { key: 'y', ctrlKey: true });
      });
      expect(view.getState().project.layouts).toHaveLength(3);
      expect(view.getState().selected.layout).toBe(westPodId);
    } finally {
      view.unmount();
    }
  });
});
