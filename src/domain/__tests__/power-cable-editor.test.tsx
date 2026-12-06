import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { allPortRefs, cablePortRefs } from '../device/ports';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { CableRun } from '../design/types';
import { CableEditor } from '../../features/designer/cable-editor';
import { CablesPanel } from '../../features/designer/cables-panel';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';

const noopEditor: DesignEditor = {
  addDevice: () => ({ id: 'p1' }),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({ id: 'p2' }),
  removePlacement: () => {},
  addCable: () => 'c-new',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Rack Designer power cord CableEditor, psu/1..n EndpointEditor ports, and CablingView React keys', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  const srv = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.name.startsWith('2U Server'))!;
  const pdu0u = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'pdu-vertical-3ph')!;
  const rackWithPduBays = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.sideElements.some((e) => e.accepts?.includes('pdu')))!;
  const pduBay = rackWithPduBays.sideElements.find((e) => e.accepts?.includes('pdu'))!;

  it('exposes cablePortRefs including psu/1..n for cordable PSUs while keeping allPortRefs for data/mgmt ports', () => {
    const dataOnly = allPortRefs(srv);
    expect(dataOnly).not.toContain('psu/1');

    const connectable = cablePortRefs(srv);
    expect(connectable).toEqual([...dataOnly, 'psu/1', 'psu/2']);

    // Busbar-fed devices omit psu/* refs
    const busbarDev = { ...srv, psus: { count: 1, inlet: 'Busbar 48V', ratedW: 12000 } };
    expect(cablePortRefs(busbarDev)).toEqual(dataOnly);
  });

  it('displays power cords in CableEditor, selects psu/1 in Port, omits 0F used on non-fiber cables, and keeps fiber counts on SMF', () => {
    const d = newDesign('net-pod', 'Net Pod', rackWithPduBays.id);
    d.placements.push(
      newPlacement('pdu1', pdu0u.id, 'PDU1', { kind: 'side', elementId: pduBay.id, slot: 1 }),
      newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
    );
    const powerRun: CableRun = {
      id: 'run-pwr',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'srv1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: `${pdu0u.ports[0].id}/1` }],
      route: 'left',
      quantity: 1,
    };
    d.cables.push(powerRun);

    const html = renderToStaticMarkup(<CableEditor lib={lib} design={d} editor={noopEditor} c={powerRun} />);

    // Power cord options are present and power-c13-c14 is the selected option
    expect(html).toMatch(/<option value="power-c13-c14"[^>]*selected=""[^>]*>C13-C14 power cord/);
    expect(html).toContain('value="power-c19-c20"');

    // SRV1 Port dropdown includes psu/1 and psu/2, with psu/1 selected (not 'any')
    expect(html).toMatch(/<option value="psu\/1"[^>]*selected=""[^>]*>psu\/1<\/option>/);
    expect(html).toContain('<option value="psu/2">psu/2</option>');

    // Subtitle omits misleading '0F used' on power cords and DACs
    expect(html).toContain('A 1x C13 · B 1x C14 · straight');
    expect(html).not.toContain('0F used');

    const dacHtml = renderToStaticMarkup(
      <CableEditor lib={lib} design={d} editor={noopEditor} c={{ ...powerRun, id: 'run-dac', mediaId: 'dac-100g' }} />,
    );
    expect(dacHtml).not.toContain('0F used');

    // Fiber cables still show fiber count and unused fibers
    const fiberHtml = renderToStaticMarkup(
      <CableEditor lib={lib} design={d} editor={noopEditor} c={{ ...powerRun, id: 'run-smf', mediaId: 'mpo12-4xlc-smf-breakout' }} />,
    );
    expect(fiberHtml).toContain('A 1x MPO-12F · B 4x LC · straight · 8F used');

    // CablesPanel renders the open power cord run cleanly
    const panelHtml = renderToStaticMarkup(
      <CablesPanel lib={lib} design={d} editor={noopEditor} selectedId={powerRun.id} onSelect={() => {}} />,
    );
    expect(panelHtml).toContain('SRV1 psu/1 → PDU1');
    expect(panelHtml).toMatch(/<option value="power-c13-c14"[^>]*selected=""/);
  });

  it('assigns unique title keys for stacked vertical PDU groups and multi-faceRow devices in computeCablingLayout', () => {
    // Custom multi-faceRow device where row 0 and row 1 start at the exact same x coordinate
    const stackedDev = {
      ...srv,
      id: 'srv-stacked-rows',
      ports: [
        { ...srv.ports[0], id: 'row0-a', face: 'front' as const, faceRow: 0 },
        { ...srv.ports[0], id: 'row1-a', face: 'front' as const, faceRow: 1 },
      ],
    };
    const customLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [stackedDev] });

    const d = newDesign('net-pod', 'Net Pod', rackWithPduBays.id);
    d.placements.push(
      newPlacement('pdu1', pdu0u.id, 'PDU1', { kind: 'side', elementId: pduBay.id, slot: 1 }),
      newPlacement('srv1', stackedDev.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
    );

    const layout = computeCablingLayout(customLib, d, ['front', 'rear']);
    const allDevices = [...layout.leftSide, ...layout.rightSide, ...layout.devices];
    expect(allDevices.length).toBeGreaterThanOrEqual(3);

    // Vertical 0U PDU stacks multiple groups at the exact same x coordinate, yet every title key is distinct
    const pduLayout = [...layout.leftSide, ...layout.rightSide].find((x) => x.p.id === 'pdu1')!;
    expect(pduLayout.titles.length).toBeGreaterThan(1);
    expect(new Set(pduLayout.titles.map((t) => t.x)).size).toBe(1);
    expect(new Set(pduLayout.titles.map((t) => t.key)).size).toBe(pduLayout.titles.length);

    // Multi-faceRow front face resets x on each faceRow, yet every title key is distinct
    const srvFront = layout.devices.find((x) => x.p.id === 'srv1' && x.face === 'front')!;
    expect(srvFront.titles.length).toBe(2);
    expect(new Set(srvFront.titles.map((t) => t.x)).size).toBe(1);
    expect(new Set(srvFront.titles.map((t) => t.key)).size).toBe(2);

    const svgHtml = renderToStaticMarkup(
      <CablingView lib={customLib} design={d} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(svgHtml).toContain('PDU1');
    expect(svgHtml).toContain('SRV1');
  });
});
