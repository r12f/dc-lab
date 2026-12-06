import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { estimateTopoBom } from '../domain/topo/bom';
import { hardwareProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual, topologyBom } from '../domain/topo/virtual';
import { DesignerModule } from '../features/designer/designer-module';
import { DevicesModule } from '../features/devices/devices-module';
import { OpticsModule } from '../features/optics/optics-module';
import { TopoModule } from '../features/topo/topo-module';
import { library, project } from '../test/builders';
import { click, clickButton, renderModule } from '../test/ui';

const ACME_POD_YAML = `schema: dc-lab/topology@1
name: acme-pod
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: new-switch
    rack_design: new-rack-design
    ports:
      up: { ports: "p{1-2}", optic: new-optic }
  t1:
    role: spine
    count: 2
    device_type: new-switch
    rack_design: new-rack-design
    ports:
      down: { ports: "p{1-4}", optic: new-optic }
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: new-cable
`;

const EXPECTED_MISSING_PROBLEMS = [
  'group t0: device type "new-switch" is not in the Devices module',
  'group t0: pool up optic "new-optic" is not in Optics & Cables',
  'group t1: device type "new-switch" is not in the Devices module',
  'group t1: pool down optic "new-optic" is not in Optics & Cables',
  'group t0: rack_design "new-rack-design" is not in Rack Designer',
  'group t1: rack_design "new-rack-design" is not in Rack Designer',
  't0-t1: cable "new-cable" is not in Optics & Cables',
];

describe('deleted custom references across modules are never hijacked by + New or Duplicate', () => {
  it('assigns fresh -2 IDs on + New and Duplicate in Devices, Optics & Cables, and Rack Designer while keeping topology missing-reference problems intact', async () => {
    const view = await renderModule(<DevicesModule />, { project: project(), tab: 'devices' });
    const { container } = view;

    const clickNewInSidebar = () =>
      clickButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        'sidebar + New',
      );
    const clickDuplicateInSidebar = () =>
      clickButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Duplicate',
        'sidebar Duplicate',
      );
    const clickDeleteInSidebar = () =>
      clickButton(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Delete',
        'sidebar Delete',
      );
    const pickFloatingMenuItem = (label: string) => {
      const item = container.queryAll(
        (el) => el.classList.contains('menu-item') && (el.firstChild?.textContent?.trim() ?? '') === label,
      )[0]!;
      expect(item, `menu item "${label}"`).toBeDefined();
      click(item);
    };

    clickNewInSidebar();
    pickFloatingMenuItem('Switch');
    expect(view.getState().project.devices[0]?.id).toBe('new-switch');
    act(() => {
      view.getState().update('devices', 'new-switch', (d) => ({ ...d, name: 'Acme 64x800G Fabric Switch' }));
    });

    view.rerender(<OpticsModule />);
    clickNewInSidebar();
    pickFloatingMenuItem('Optic module');
    expect(view.getState().project.optics[0]?.id).toBe('new-optic');
    act(() => {
      view.getState().update('optics', 'new-optic', (o) => ({
        ...o,
        name: 'Acme 800G LR4 Optic',
        fiberConnector: 'LC',
      }));
    });

    clickNewInSidebar();
    pickFloatingMenuItem('Cable');
    expect(view.getState().project.cableMedia[0]?.id).toBe('new-cable');
    act(() => {
      view.getState().update('cableMedia', 'new-cable', (c) => ({ ...c, name: 'Acme Duplex SMF Patch' }));
    });

    view.rerender(<DesignerModule />);
    clickNewInSidebar();
    clickButton(container, 'Create');
    expect(view.getState().project.rackDesigns[0]?.id).toBe('new-rack-design');

    const paletteSw = container.queryAll(
      (el) => el.classList.contains('palette-item') && el.textContent.includes('Acme 64x800G Fabric Switch'),
    )[0]!;
    expect(paletteSw).toBeDefined();
    act(() => {
      paletteSw.dispatch('dblclick', { bubbles: true });
    });
    expect(view.getState().project.rackDesigns[0]?.placements).toHaveLength(1);

    view.rerender(<TopoModule />);
    clickNewInSidebar();
    const topoId = view.getState().project.topologies[0]!.id;
    act(() => {
      view.getState().update('topologies', topoId, (t) => ({ ...t, source: ACME_POD_YAML }));
    });
    expect(container.querySelector('.topo-problems')?.textContent).toContain('No problems.');

    view.rerender(<DevicesModule />);
    act(() => {
      view.getState().select('devices', 'new-switch');
    });
    clickDeleteInSidebar();
    expect(view.getState().project.devices).toHaveLength(0);

    view.rerender(<OpticsModule />);
    act(() => {
      view.getState().select('optics', 'optic:new-optic');
    });
    clickDeleteInSidebar();
    act(() => {
      view.getState().select('optics', 'cable:new-cable');
    });
    clickDeleteInSidebar();
    expect(view.getState().project.optics).toHaveLength(0);
    expect(view.getState().project.cableMedia).toHaveLength(0);

    view.rerender(<DesignerModule />);
    act(() => {
      view.getState().select('designer', 'new-rack-design');
    });
    clickDeleteInSidebar();
    expect(view.getState().project.rackDesigns).toHaveLength(0);

    view.rerender(<TopoModule />);
    const problemsAfterDelete = container.querySelector('.topo-problems')?.textContent ?? '';
    for (const msg of EXPECTED_MISSING_PROBLEMS) {
      expect(problemsAfterDelete).toContain(msg);
    }

    view.rerender(<DevicesModule />);
    clickNewInSidebar();
    pickFloatingMenuItem('Switch');
    const mgmtSwitch = view.getState().project.devices[0]!;
    expect(mgmtSwitch.id).toBe('new-switch-2');
    act(() => {
      view.getState().update('devices', mgmtSwitch.id, (d) => ({
        ...d,
        name: 'Acme 48x1G Mgmt Switch',
        power: { typicalW: 300, maxW: 400 },
      }));
    });

    view.rerender(<OpticsModule />);
    clickNewInSidebar();
    pickFloatingMenuItem('Optic module');
    const mgmtOptic = view.getState().project.optics[0]!;
    expect(mgmtOptic.id).toBe('new-optic-2');
    act(() => {
      view.getState().update('optics', mgmtOptic.id, (o) => ({
        ...o,
        name: 'Acme 10G SFP+ Optic',
        fiberConnector: 'LC',
        powerW: 15,
      }));
    });

    clickNewInSidebar();
    pickFloatingMenuItem('Cable');
    const mgmtCable = view.getState().project.cableMedia[0]!;
    expect(mgmtCable.id).toBe('new-cable-2');
    act(() => {
      view.getState().update('cableMedia', mgmtCable.id, (c) => ({ ...c, name: 'Acme Mgmt SMF Patch' }));
    });

    view.rerender(<DesignerModule />);
    clickNewInSidebar();
    clickButton(container, 'Create');
    expect(view.getState().project.rackDesigns[0]?.id).toBe('new-rack-design-2');

    view.rerender(<TopoModule />);
    const problemsAfterNew = container.querySelector('.topo-problems')?.textContent ?? '';
    for (const msg of EXPECTED_MISSING_PROBLEMS) {
      expect(problemsAfterNew).toContain(msg);
    }
    expect(problemsAfterNew).not.toContain('No problems.');

    const curProject = view.getState().project;
    const lib = library(curProject);
    const v = parseVirtual(curProject.topologies[0]!.source);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw, curProject.rackDesigns).map((p) => p.message)).toEqual(
      EXPECTED_MISSING_PROBLEMS,
    );
    const bom = estimateTopoBom(lib, v, topologyBom(curProject.topologies[0]!.source) ?? {}, hw);
    expect(bom.lines.some((l) => l.item.includes('Acme 48x1G Mgmt Switch'))).toBe(false);
    expect(bom.lines.some((l) => l.item.includes('Acme 10G SFP+ Optic'))).toBe(false);
    expect(bom.cableBom[0]?.qty).toBe(0);
    expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme 48x1G Mgmt Switch');
    expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme 10G SFP+ Optic');
    expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme Mgmt SMF Patch');

    const syn = synthesizeDcLayoutFromTopo({ topo: v, rackDesigns: curProject.rackDesigns, lib });
    expect(syn.layout.assignments).toHaveLength(0);
    expect(syn.warnings).toContain('Group "t0": rack_design "new-rack-design" was not found in project rack designs.');
    expect(syn.warnings).toContain('Group "t1": rack_design "new-rack-design" was not found in project rack designs.');

    act(() => {
      view.getState().upsert('topologies', {
        id: 'copy-pod',
        source: `schema: dc-lab/topology@1
name: copy-pod
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: new-switch-2-copy
    rack_design: new-rack-design-2-copy
    ports:
      up:
        ports: "p{1-2}"
        optic: new-optic-2-copy
topo:
  - name: self
    from: { group: t0, ports: up }
    to: { group: t0, ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: new-cable-2-copy
`,
      });
    });

    view.rerender(<DevicesModule />);
    act(() => {
      view.getState().select('devices', 'new-switch-2');
    });
    clickDuplicateInSidebar();
    expect(view.getState().project.devices.map((d) => d.id)).toContain('new-switch-2-copy-2');

    view.rerender(<OpticsModule />);
    act(() => {
      view.getState().select('optics', 'optic:new-optic-2');
    });
    clickDuplicateInSidebar();
    expect(view.getState().project.optics.map((o) => o.id)).toContain('new-optic-2-copy-2');

    act(() => {
      view.getState().select('optics', 'cable:new-cable-2');
    });
    clickDuplicateInSidebar();
    expect(view.getState().project.cableMedia.map((c) => c.id)).toContain('new-cable-2-copy-2');

    view.rerender(<DesignerModule />);
    act(() => {
      view.getState().select('designer', 'new-rack-design-2');
    });
    clickDuplicateInSidebar();
    expect(view.getState().project.rackDesigns.map((d) => d.id)).toContain('new-rack-design-2-copy-2');
  });
});
