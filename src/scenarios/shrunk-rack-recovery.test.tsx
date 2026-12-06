import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { effectiveLengthM, estimateLengthM } from '../domain/design/cabling';
import { cableIssues } from '../domain/design/connectors';
import { expandPlacements, isUnmountedPlacement, newPlacement, placementProblem, recoveryMount } from '../domain/design/placement';
import { newSideElement } from '../domain/rack/side-elements';
import type { RackTemplate } from '../domain/rack/types';
import { rackGeometry } from '../drawing/rack-geometry';
import { DesignInspector } from '../features/designer/design-inspector';
import { DesignerModule } from '../features/designer/designer-module';
import { placementRect } from '../features/designer/placed-device';
import { RackElevation } from '../features/designer/rack-elevation';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';
import { clickButton, renderModule } from '../test/ui';

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Downsized rack Units and side-element Slots unmounted recovery', () => {
  const sw64 = device({
    id: 'sw-64-shrunk',
    name: '64x800G OSFP Switch (2PSU)',
    category: 'switch',
    height: { units: 2 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
  });
  const pdu3ph = device({
    id: 'pdu-3ph-shrunk',
    name: '0U 3-Phase PDU 34.6kW 415V 60A',
    category: 'pdu',
    height: { units: 0 },
    ports: [portGroup({ id: 'bank-a-c19', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
  });
  const srv2u = device({
    id: 'srv-2u-rec',
    name: '2U Server',
    category: 'server',
    height: { units: 2 },
    depthMm: 800,
    ports: [],
  });
  const halfDepthSw = device({
    id: 'sw-half-rec',
    name: '32x100G QSFP28 Switch',
    category: 'switch',
    height: { units: 1 },
    depthMm: 450,
    ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
  });
  const blanking = device({
    id: 'blanking-panel-rec',
    name: 'Blanking Panel',
    category: 'blanking-panel',
    height: { units: 1 },
    depthMm: 20,
    repeatable: true,
  });

  it('surfaces placements displaced by shrinking Units or Slots in Unmounted devices and inside RackElevation viewBox', () => {
    const shrunkRack: RackTemplate = rackFrame({
      id: 'new-rack',
      units: 32,
      sideElements: [
        { ...newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1200, units: 32 }), slots: [{ position: 1, units: 32 }] },
      ],
    });
    const lib = library({ racks: [shrunkRack], devices: [sw64, pdu3ph] });
    const design = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      abbr: 'CMP',
      templateId: shrunkRack.id,
      placements: [
        newPlacement('sw1', sw64.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
        newPlacement('pdu1', pdu3ph.id, 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 }),
        newPlacement('pdu2', pdu3ph.id, 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 }),
        newPlacement('pdu3', pdu3ph.id, 'PDU3', { kind: 'side', elementId: 'sidepod-left', slot: 3 }),
      ],
      cables: [
        {
          id: 'c-pwr',
          mediaId: 'power-c19-c20',
          from: [{ placementId: 'sw1', portRef: 'psu/1' }],
          to: [{ placementId: 'pdu3', portRef: 'bank-a-c19/1' }],
          route: 'left',
          quantity: 1,
        },
      ],
    });

    expect(design.placements.map((p) => [p.label, isUnmountedPlacement(lib, design, p)])).toEqual([
      ['SW1', true],
      ['PDU1', false],
      ['PDU2', true],
      ['PDU3', true],
    ]);

    const geo = rackGeometry(shrunkRack);
    expect(placementRect(design.placements[0]!, sw64, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(placementRect(design.placements[1]!, pdu3ph, shrunkRack, geo).h).toBeGreaterThan(0);
    expect(placementRect(design.placements[2]!, pdu3ph, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(placementRect(design.placements[3]!, pdu3ph, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });

    expect(estimateLengthM(lib, design, design.cables[0]!)).toBeUndefined();
    expect(effectiveLengthM(lib, design, design.cables[0]!)).toBe(0);
    expect(cableIssues(lib, design, design.cables[0]!)).toEqual([
      'A SW1 psu/1: SW1 does not fit (units 41-42 of 32)',
      'B PDU3 bank-a-c19/1: Sidepod L has no slot 3',
    ]);

    const svgHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={design}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svgHtml)!;
    expect(vbMatch).toBeTruthy();
    const [, vbXStr, vbYStr, vbWStr, vbHStr] = vbMatch;
    const vbMaxX = Number(vbXStr) + Number(vbWStr);
    const vbY = Number(vbYStr);
    const vbMaxY = vbY + Number(vbHStr);

    for (const m of svgHtml.matchAll(/<rect\b([^>]*)\/>/g)) {
      const attrs = m[1]!;
      const x = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      const y = Number(/\by="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect(y).toBeGreaterThanOrEqual(vbY);
      expect(y + h).toBeLessThanOrEqual(vbMaxY);
      expect(x + w).toBeLessThanOrEqual(vbMaxX);
    }
    expect(svgHtml).toContain('data-unmounted="true"');
    expect(svgHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) — Does not fit (units 41-42 of 32)');
    expect(svgHtml).toContain('PDU2 · 0U 3-Phase PDU 34.6kW 415V 60A — Sidepod L has no slot 2');
    expect(svgHtml).toContain('PDU3 · 0U 3-Phase PDU 34.6kW 415V 60A — Sidepod L has no slot 3');

    const unselectedHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={design}
        editor={noopEditor}
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(unselectedHtml).toContain('Unmounted devices');
    expect(unselectedHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) ⚠');
    expect(unselectedHtml).toContain('PDU2 · 0U 3-Phase PDU 34.6kW 415V 60A ⚠');
    expect(unselectedHtml).toContain('PDU3 · 0U 3-Phase PDU 34.6kW 415V 60A ⚠');
    expect(unselectedHtml).not.toContain('PDU1 ·');

    const selectedSw1Html = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={design}
        editor={noopEditor}
        placementId="sw1"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(selectedSw1Html).toContain('← Unmounted devices (3)');
    expect(selectedSw1Html).toContain('⚠ Does not fit (units 41-42 of 32)');
    expect(selectedSw1Html).toContain('Move to free unit (1)');
    expect(selectedSw1Html).toContain('Remove device');
  });

  it('honors repeat stack height and preserves Rear mount face before opposite-face fallback in recoveryMount and DesignerModule', async () => {
    const rack42 = rackFrame({ id: 'rk-42-rec', units: 42, depthMm: 1000 });
    const lib = library({ racks: [rack42], devices: [srv2u, halfDepthSw, blanking] });

    const caseADesign = rackDesign({
      id: 'case-a',
      name: 'Server Rack',
      abbr: 'SRV',
      templateId: rack42.id,
      placements: [
        newPlacement('srv1', srv2u.id, 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
        { ...newPlacement('bp1', blanking.id, 'BP1', { kind: 'rack', position: 45, face: 'front' }), repeat: 4 },
      ],
    });
    expect(recoveryMount(lib, caseADesign, caseADesign.placements[1]!)).toEqual({
      kind: 'rack',
      position: 4,
      face: 'front',
    });

    const inBoundsOverlap = rackDesign({
      id: 'overlap-stack',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('bp1', blanking.id, 'BP1', { kind: 'rack', position: 2, face: 'front' }), repeat: 4 },
        newPlacement('sw1', halfDepthSw.id, 'SW1', { kind: 'rack', position: 5, face: 'front' }),
      ],
    });
    expect(placementProblem(lib, inBoundsOverlap, blanking, inBoundsOverlap.placements[0]!.mount, 'bp1')).toBe('Overlaps SW1');
    expect(recoveryMount(lib, inBoundsOverlap, inBoundsOverlap.placements[0]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });

    const noRoomForFour = rackDesign({
      id: 'no-room-4',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('front-fill', blanking.id, 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 39 },
        { ...newPlacement('rear-fill', blanking.id, 'BPR1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 39 },
        { ...newPlacement('bp4', blanking.id, 'BP40', { kind: 'rack', position: 45, face: 'front' }), repeat: 4 },
      ],
    });
    expect(recoveryMount(lib, noRoomForFour, noRoomForFour.placements[2]!)).toBeUndefined();
    const tightHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={noRoomForFour}
        editor={noopEditor}
        placementId="bp4"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(tightHtml).not.toContain('Move to free unit');

    const caseBDesign = rackDesign({
      id: 'case-b',
      name: 'Rear Switch Rack',
      abbr: 'RSW',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('bp1', blanking.id, 'BP1', { kind: 'rack', position: 1, face: 'front' }), repeat: 42 },
        newPlacement('sw1', halfDepthSw.id, 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
      ],
    });
    expect(recoveryMount(lib, caseBDesign, caseBDesign.placements[1]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'rear',
    });

    const bothFacesOpen = rackDesign({
      id: 'both-faces',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('rear-bp', blanking.id, 'BP1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 2 },
        newPlacement('sw1', halfDepthSw.id, 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
      ],
    });
    expect(recoveryMount(lib, bothFacesOpen, bothFacesOpen.placements[1]!)).toEqual({
      kind: 'rack',
      position: 3,
      face: 'rear',
    });

    const rearFullFrontOpen = rackDesign({
      id: 'rear-full',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('front-bp', blanking.id, 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
        { ...newPlacement('rear-bp', blanking.id, 'BPR1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 42 },
        newPlacement('sw1', halfDepthSw.id, 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
      ],
    });
    expect(recoveryMount(lib, rearFullFrontOpen, rearFullFrontOpen.placements[2]!)).toEqual({
      kind: 'rack',
      position: 5,
      face: 'front',
    });
    expect(
      renderToStaticMarkup(
        <DesignInspector
          lib={lib}
          design={rearFullFrontOpen}
          editor={noopEditor}
          placementId="sw1"
          tab="placement"
          onSelectPlacement={() => {}}
          onTabChange={() => {}}
          onSelectCable={() => {}}
          onError={() => {}}
        />,
      ),
    ).toContain('Move to free unit (5, Front)');

    const frontFullRearOpen = rackDesign({
      id: 'front-full',
      templateId: rack42.id,
      placements: [
        { ...newPlacement('front-bp', blanking.id, 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 42 },
        newPlacement('rear-sw', halfDepthSw.id, 'SW2', { kind: 'rack', position: 1, face: 'rear' }),
        newPlacement('sw1', halfDepthSw.id, 'SW1', { kind: 'rack', position: 44, face: 'front' }),
      ],
    });
    expect(recoveryMount(lib, frontFullRearOpen, frontFullRearOpen.placements[2]!)).toEqual({
      kind: 'rack',
      position: 2,
      face: 'rear',
    });
    expect(
      renderToStaticMarkup(
        <DesignInspector
          lib={lib}
          design={frontFullRearOpen}
          editor={noopEditor}
          placementId="sw1"
          tab="placement"
          onSelectPlacement={() => {}}
          onTabChange={() => {}}
          onSelectCable={() => {}}
          onError={() => {}}
        />,
      ),
    ).toContain('Move to free unit (2, Rear)');

    const view = await renderModule(<DesignerModule />, {
      project: project({
        name: 'Recovery Test',
        racks: [rack42],
        devices: [srv2u, halfDepthSw, blanking],
        rackDesigns: [structuredClone(caseADesign), structuredClone(caseBDesign)],
      }),
      tab: 'designer',
      selected: { designer: 'case-a' },
    });

    clickButton(view.container, 'Device');
    clickButton(view.container, 'BP1 · Blanking Panel ⚠');
    expect(
      view.container
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Move to free unit'))
        .map((b) => b.textContent),
    ).toEqual(['Move to free unit (4)']);

    clickButton(view.container, 'Move to free unit (4)');
    const movedCaseA = view.getState().project.rackDesigns.find((d) => d.id === 'case-a')!;
    const movedBp1 = movedCaseA.placements.find((p) => p.id === 'bp1')!;
    expect(movedBp1.mount).toEqual({ kind: 'rack', position: 4, face: 'front' });
    expect(movedBp1.repeat).toBe(4);
    expect(isUnmountedPlacement(lib, movedCaseA, movedBp1)).toBe(false);
    expect(view.container.queryAll((el) => el.className === 'toolbar-msg').map((e) => e.textContent)).toEqual([]);

    act(() => {
      view.getState().select('designer', 'case-b');
    });
    clickButton(view.container, 'SW1 · 32x100G QSFP28 Switch ⚠');
    expect(
      view.container
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Move to free unit'))
        .map((b) => b.textContent),
    ).toEqual(['Move to free unit (1)']);

    clickButton(view.container, 'Move to free unit (1)');
    const movedCaseB = view.getState().project.rackDesigns.find((d) => d.id === 'case-b')!;
    const movedSw1 = movedCaseB.placements.find((p) => p.id === 'sw1')!;
    expect(movedSw1.mount).toEqual({ kind: 'rack', position: 1, face: 'rear' });
    expect(isUnmountedPlacement(lib, movedCaseB, movedSw1)).toBe(false);
    expect(expandPlacements(lib, movedCaseB).find((i) => i.id === 'sw1')?.mount).toEqual({
      kind: 'rack',
      position: 1,
      face: 'rear',
    });
  });
});
