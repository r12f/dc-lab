import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../../domain/bom/rack-bom';
import { cableRunEndOrientation, isCompatibleCableRun } from '../../domain/design/cabling';
import { cableIssues } from '../../domain/design/connectors';
import { reconcileDesignPorts } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import type { CableRun, RackDesign } from '../../domain/design/types';
import { newLayout } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
import { tracePortKey, traceTopology } from '../../domain/layout/topo-trace';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { clickButton, render, setSelectValue } from '../../test/ui';
import { CableEditor } from './cable-editor';
import { CablesPanel } from './cables-panel';
import { DesignInspector, type InspectorTab } from './design-inspector';
import type { DesignEditor } from './use-design-editor';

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

describe('CableEditor', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const mmcPanel = device({
    id: 'pp-mmc',
    category: 'patch-panel',
    ports: [portGroup({ id: 'fm1', formFactor: 'MMC-16', count: 4, connectorsPerPort: 4, speedGbps: 0, lanes: 16, cableGender: 'male' })],
  });
  const mpo8Panel = device({
    id: 'pp-mpo8',
    category: 'patch-panel',
    ports: [portGroup({ id: 'fc1', formFactor: 'MPO-8', count: 8, speedGbps: 0, lanes: 8, cableGender: 'female' })],
  });
  const consoleSrv = device({
    id: 'con-srv',
    category: 'console-server',
    ports: [portGroup({ id: 'async', role: 'console', formFactor: '68-pin', count: 4, speedGbps: 0, lanes: 8 })],
  });
  const mgmtSw = device({
    id: 'mgmt-sw',
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
  });
  const lib = library({ devices: [swOsfp, mmcPanel, mpo8Panel, consoleSrv, mgmtSw] });

  it('disables Quantity on bound runs, sets Length m min="0.5", and shows + A connector on reverse breakout runs', () => {
    const boundRun: CableRun = {
      id: 'b1',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 1,
      lengthM: 0,
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    };
    const design = rackDesign({
      id: 'd1',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [boundRun],
    });

    const html = renderToStaticMarkup(<CableEditor lib={lib} design={design} editor={noopEditor} c={boundRun} />);
    expect(html).toMatch(/Quantity<\/span><input[^>]*disabled=""/);
    expect(html).toMatch(/Length m<\/span><input[^>]*min="0\.5"/);

    const octalRun: CableRun = {
      id: 'c-octal',
      mediaId: 'async-octal-68pin-8xrj45',
      from: [{ placementId: 'mgmt1', portRef: 'rj45/1' }, { placementId: 'mgmt1', portRef: 'rj45/2' }],
      to: [{ placementId: 'con1', portRef: 'async/1' }],
      route: 'right',
      quantity: 1,
    };
    const octalDesign = rackDesign({
      id: 'd-octal',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('con1', consoleSrv.id, 'CON1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('mgmt1', mgmtSw.id, 'MGMT1', { kind: 'rack', position: 14, face: 'front' }),
      ],
      cables: [octalRun],
    });
    const octalHtml = renderToStaticMarkup(<CableEditor lib={lib} design={octalDesign} editor={noopEditor} c={octalRun} />);
    expect(octalHtml).toContain('+ A connector (2/8)');
    expect(octalHtml).not.toContain('+ B connector');
  });

  it('adds A connectors on reverse breakout cables, preserves them through reconcileDesignPorts, and trims unbound excess on media change', async () => {
    let liveDesign: RackDesign = rackDesign({
      id: 'd-y',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('pp1', mmcPanel.id, 'PP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pp2', mpo8Panel.id, 'PP2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    let livePlacementId: string | undefined = 'pp2';
    let liveTab: InspectorTab = 'cables';
    let liveCableId: string | undefined;
    let seq = 1;

    const makeElement = () => (
      <DesignInspector
        lib={lib}
        design={liveDesign}
        editor={{
          ...noopEditor,
          addCable: (cable) => {
            const id = `c-${seq++}`;
            liveDesign = reconcileDesignPorts(lib, { ...liveDesign, cables: [...liveDesign.cables, { ...cable, id }] });
            view.rerender(makeElement());
            return id;
          },
          updateCable: (id, fn) => {
            liveDesign = reconcileDesignPorts(lib, { ...liveDesign, cables: liveDesign.cables.map((c) => (c.id === id ? fn(c) : c)) });
            view.rerender(makeElement());
          },
          removeCable: (id) => {
            liveDesign = reconcileDesignPorts(lib, { ...liveDesign, cables: liveDesign.cables.filter((c) => c.id !== id) });
            view.rerender(makeElement());
          },
        }}
        placementId={livePlacementId}
        onSelectPlacement={(id) => {
          livePlacementId = id;
          view.rerender(makeElement());
        }}
        tab={liveTab}
        onTabChange={(t) => {
          liveTab = t;
          view.rerender(makeElement());
        }}
        cableId={liveCableId}
        onSelectCable={(id) => {
          liveCableId = id;
          view.rerender(makeElement());
        }}
        onError={() => {}}
      />
    );

    const view = await render(makeElement());

    const selectByLabel = (labelText: string, occ = 0) =>
      view.container.queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent === labelText)[occ]!.querySelector('select')!;

    clickButton(view.container, '+ Cable');
    expect(liveDesign.cables[0]?.from[0]?.placementId).toBe('pp2');
    expect(liveDesign.cables[0]?.to[0]?.placementId).toBe('pp1');

    setSelectValue(selectByLabel('Cable'), 'mmc16-2xmpo8-y-smf');
    const buttonTexts = view.container.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent);
    expect(buttonTexts).toContain('+ A connector (1/2)');
    expect(buttonTexts.some((t) => t.startsWith('+ B connector'))).toBe(false);

    clickButton(view.container, '+ A connector (1/2)');
    expect(liveDesign.cables[0]!.from).toHaveLength(2);
    expect(liveDesign.cables[0]!.to).toHaveLength(1);
    expect(cableIssues(lib, liveDesign, liveDesign.cables[0]!)).toEqual([]);

    setSelectValue(selectByLabel('Port', 0), 'fc1/1');
    setSelectValue(selectByLabel('Port', 1), 'fc1/2');
    setSelectValue(selectByLabel('Port', 2), 'fm1/1');

    const pinned = liveDesign.cables[0]!;
    expect(pinned.from).toEqual([
      { placementId: 'pp2', portRef: 'fc1/1', connector: 1 },
      { placementId: 'pp2', portRef: 'fc1/2', connector: 1 },
    ]);
    expect(pinned.to).toEqual([{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }]);
    expect(cableRunEndOrientation(lib, liveDesign, pinned)).toEqual({ fromSide: 'b', toSide: 'a' });
    expect(isCompatibleCableRun(lib, liveDesign, pinned)).toBe(true);
    expect(view.container.queryAll((el) => el.className === 'warn')).toHaveLength(0);
    expect(buildRackBom(lib, liveDesign).find((l) => l.itemTypeId === 'mmc16-2xmpo8-y-smf')).toMatchObject({ qty: 1 });

    const rowAdded = addRowAfter(newLayout('dc-y', 'Hall Y'));
    const layout = { ...rowAdded.layout, assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: liveDesign.id, label: 'Row1-01' }] };
    const traced = traceTopology(lib, (id) => (id === liveDesign.id ? liveDesign : undefined), layout, {
      assignmentId: 'a1',
      ports: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
    });
    const tracedEnds = new Set(traced.links.flatMap((l) => [l.a, l.b]));
    expect(tracedEnds.has(tracePortKey({ assignmentId: 'a1', placementId: 'pp2', portRef: 'fc1/1' }))).toBe(true);
    expect(tracedEnds.has(tracePortKey({ assignmentId: 'a1', placementId: 'pp2', portRef: 'fc1/2' }))).toBe(true);

    setSelectValue(selectByLabel('Port', 0), '');
    setSelectValue(selectByLabel('Port', 1), '');
    setSelectValue(selectByLabel('Port', 2), '');
    setSelectValue(selectByLabel('Cable'), 'mmc16-to-mpo8-smf');
    expect(liveDesign.cables[0]!.from).toHaveLength(1);
    expect(liveDesign.cables[0]!.to).toHaveLength(1);
    expect(cableIssues(lib, liveDesign, liveDesign.cables[0]!)).toEqual([]);
  });

  it('displays power cords with psu/1..n Port options, omits 0F used on non-fiber cables, and keeps fiber counts on SMF', () => {
    const rack = rackFrame({
      id: 'rk-pwr',
      units: 42,
      sideElements: [
        { id: 'pdu-bay-l', name: 'PDU bay L', side: 'left', widthMm: 100, depthMm: 1000, slots: [{ position: 1, units: 42 }], weightKg: 5, accepts: ['pdu'], faces: 'rear', inside: true },
      ],
    });
    const srv = device({
      id: 'srv-pwr',
      category: 'server',
      height: { units: 2 },
      psus: { count: 2, inlet: 'C14', ratedW: 1200 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 })],
    });
    const pdu0u = device({
      id: 'pdu-0u-pwr',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
    });
    const pwrLib = library({ racks: [rack], devices: [srv, pdu0u] });
    const powerRun: CableRun = {
      id: 'run-pwr',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'srv1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }],
      route: 'left',
      quantity: 1,
    };
    const d = rackDesign({
      id: 'net-pod',
      templateId: rack.id,
      placements: [
        newPlacement('pdu1', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
      ],
      cables: [powerRun],
    });

    const html = renderToStaticMarkup(<CableEditor lib={pwrLib} design={d} editor={noopEditor} c={powerRun} />);
    expect(html).toMatch(/<option value="power-c13-c14"[^>]*selected=""[^>]*>C13-C14 power cord/);
    expect(html).toContain('value="power-c19-c20"');
    expect(html).toMatch(/<option value="psu\/1"[^>]*selected=""[^>]*>psu\/1<\/option>/);
    expect(html).toContain('<option value="psu/2">psu/2</option>');
    expect(html).toContain('A 1x C13 · B 1x C14 · straight');
    expect(html).not.toContain('0F used');

    const dacHtml = renderToStaticMarkup(
      <CableEditor lib={pwrLib} design={d} editor={noopEditor} c={{ ...powerRun, id: 'run-dac', mediaId: 'dac-100g' }} />,
    );
    expect(dacHtml).not.toContain('0F used');

    const fiberHtml = renderToStaticMarkup(
      <CableEditor
        lib={pwrLib}
        design={d}
        editor={noopEditor}
        c={{ ...powerRun, id: 'run-smf', mediaId: 'mpo12-4xlc-smf-breakout' }}
      />,
    );
    expect(fiberHtml).toContain('A 1x MPO-12F · B 4x LC · straight · 8F used');

    const panelHtml = renderToStaticMarkup(
      <CablesPanel lib={pwrLib} design={d} editor={noopEditor} selectedId={powerRun.id} onSelect={() => {}} />,
    );
    expect(panelHtml).toContain('SRV1 psu/1 → PDU1');
    expect(panelHtml).toMatch(/<option value="power-c13-c14"[^>]*selected=""/);
  });
});
