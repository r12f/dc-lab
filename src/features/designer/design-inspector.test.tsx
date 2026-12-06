import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newPlacement } from '../../domain/design/placement';
import type { CableRun, RackDesign } from '../../domain/design/types';
import type { ItemVariant } from '../../domain/items/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, clickButton, render, setSelectValue } from '../../test/ui';
import { DesignInspector, type InspectorTab } from './design-inspector';
import type { DesignEditor } from './use-design-editor';

const noopEditor = {} as DesignEditor;

describe('DesignInspector', () => {
  it('lists unmounted side-element devices on the placement tab so users can select or remove them', () => {
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const rackWithoutLeftBay = rackFrame({
      ...structuredClone(baseRack),
      id: 'rack-no-left-bay',
      sideElements: baseRack.sideElements.filter((e) => e.id !== 'pdu-bay-l'),
    });
    const pdu = device({ id: 'pdu-9kw', name: '0U Single-Phase PDU 9kW', category: 'pdu', height: { units: 0 } });
    const lib = library({ devices: [pdu], racks: [rackWithoutLeftBay] });
    const design = rackDesign({
      id: 'd-unmounted',
      templateId: rackWithoutLeftBay.id,
      placements: [newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })],
    });

    const html = renderToStaticMarkup(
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
    expect(html).toContain('Unmounted devices');
    expect(html).toContain('PDU1 · 0U Single-Phase PDU 9kW ⚠');
  });

  it('clears port selection on placement switch, trims unbound excess endpoints on cable switch, preserves bound excess ends with numbered labels, and clears selectedId when folding details', async () => {
    const sw64 = device({
      id: 'sw-64',
      name: '64x800G OSFP Switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const sw32 = device({
      id: 'sw-32',
      name: '32x800G OSFP Switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 32, speedGbps: 800, lanes: 8 })],
    });
    const rack = rackFrame({ id: 'rk-42', units: 42 });
    const lib = library({ racks: [rack], devices: [sw64, sw32] });

    let liveDesign: RackDesign = rackDesign({
      id: 'd-1',
      name: 'Leaf Rack',
      templateId: rack.id,
      placements: [
        newPlacement('p-sw1', sw64.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p-sw2', sw32.id, 'SW2', { kind: 'rack', position: 5, face: 'front' }),
      ],
    });
    let livePlacementId: string | undefined = 'p-sw1';
    let liveTab: InspectorTab = 'placement';
    let liveCableId: string | undefined;
    let nextCableNum = 1;

    const makeElement = () => (
      <DesignInspector
        lib={lib}
        design={liveDesign}
        editor={{
          ...noopEditor,
          addDevice: () => ({}),
          moveTo: () => undefined,
          setRepeat: () => undefined,
          updatePlacement: (id, fn) => {
            liveDesign = { ...liveDesign, placements: liveDesign.placements.map((p) => (p.id === id ? fn(p) : p)) };
            view.rerender(makeElement());
          },
          duplicatePlacement: () => ({}),
          removePlacement: () => {},
          addCable: (cable) => {
            const id = `c-${nextCableNum++}`;
            liveDesign = { ...liveDesign, cables: [...liveDesign.cables, { ...cable, id }] };
            view.rerender(makeElement());
            return id;
          },
          addCables: () => [],
          updateCable: (id, fn) => {
            liveDesign = { ...liveDesign, cables: liveDesign.cables.map((c) => (c.id === id ? fn(c) : c)) };
            view.rerender(makeElement());
          },
          removeCable: (id) => {
            liveDesign = { ...liveDesign, cables: liveDesign.cables.filter((c) => c.id !== id) };
            view.rerender(makeElement());
          },
          setCrossRack: () => {},
          rename: () => {},
          setAbbr: () => {},
          pickBomItem: () => {},
          setSiAdjustable: () => {},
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

    const port64Title = view.container.queryAll(
      (el) => el.tagName.toUpperCase() === 'TITLE' && el.textContent.includes('(osfp/64)'),
    )[0]!;
    expect(port64Title).toBeDefined();
    click(port64Title.parentNode as FakeElement);
    expect(view.container.textContent).toContain('Port osfp/64');

    livePlacementId = 'p-sw2';
    view.rerender(makeElement());
    expect(view.container.textContent).toContain('32x800G OSFP Switch');
    expect(view.container.textContent).not.toContain('Port osfp/64');
    expect(view.container.textContent).toContain('Click a port to override its breakout or optic.');

    liveTab = 'cables';
    view.rerender(makeElement());
    clickButton(view.container, '+ Cable');
    expect(liveCableId).toBe('c-1');

    const findSelectByLabel = (labelText: string) =>
      view.container
        .queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent === labelText)[0]!
        .querySelector('select')!;

    setSelectValue(findSelectByLabel('Cable'), 'mpo12-4xlc-smf-breakout');
    for (let k = 0; k < 3; k++) {
      clickButton(view.container, (el) => el.textContent.startsWith('+ B connector'));
    }
    expect(liveDesign.cables[0]!.to).toHaveLength(4);

    setSelectValue(findSelectByLabel('Cable'), 'dac-800g');
    expect(liveDesign.cables[0]!.to).toHaveLength(1);
    const deviceFieldLabels = view.container
      .queryAll((el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').endsWith('device'))
      .map((el) => el.firstChild?.textContent);
    expect(deviceFieldLabels).toEqual(['A device', 'B device']);
    expect(view.container.textContent).not.toContain('4 B ends but cable has 1 B connector(s)');
    expect(view.container.textContent).not.toContain('Remove B1');

    const boundRun: CableRun = {
      id: 'c-1',
      from: [{ placementId: 'p-sw1', portRef: 'osfp/1' }],
      to: [
        { placementId: 'p-sw2', portRef: 'osfp/1' },
        { placementId: 'p-sw2', portRef: 'osfp/2' },
        { placementId: 'p-sw2', portRef: 'osfp/3' },
        { placementId: 'p-sw2', portRef: 'osfp/4' },
      ],
      route: 'left',
      mediaId: 'mpo12-4xlc-smf-breakout',
      quantity: 1,
    };
    liveDesign = { ...liveDesign, cables: [boundRun] };
    view.rerender(makeElement());
    setSelectValue(findSelectByLabel('Cable'), 'dac-800g');
    expect(liveDesign.cables[0]!.to).toHaveLength(4);
    const boundLabels = view.container
      .queryAll((el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').endsWith('device'))
      .map((el) => el.firstChild?.textContent);
    expect(boundLabels).toEqual(['A device', 'B1 device', 'B2 device', 'B3 device', 'B4 device']);

    const detailsEl = view.container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
    expect(detailsEl.open).toBe(true);
    act(() => {
      detailsEl.open = false;
      detailsEl.dispatch('toggle', { bubbles: false });
    });
    expect(liveCableId).toBeUndefined();
    expect(detailsEl.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(0);
    expect(view.container.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
  });

  it('renders the selected BOM vendor SKU typical power including Repeat count in Device Instance summary', () => {
    const rack = rackFrame({ id: 'rk-42-sku', units: 42 });
    const sw = device({
      id: 'acme-edge-switch',
      name: 'Acme Edge Switch',
      category: 'switch',
      height: { units: 1 },
      power: { typicalW: 300, maxW: 500 },
    });
    const repeatableServer = device({
      id: 'acme-blade',
      name: 'Acme Compute Node',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 300, maxW: 500 },
      repeatable: true,
    });
    const swSku: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900, maxW: 1200, weightKg: 25 },
    };
    const bladeSku: ItemVariant = {
      id: 'acme-blade-100',
      name: 'Acme BLADE-100',
      target: 'device',
      itemId: repeatableServer.id,
      vendor: 'Acme',
      model: 'BLADE-100',
      properties: {},
      specs: { typicalW: 450 },
    };
    const lib = library({ racks: [rack], devices: [sw, repeatableServer], variants: [swSku, bladeSku] });

    const unpickedDesign = rackDesign({
      id: 'd-cmp',
      name: 'Compute Rack',
      abbr: 'CMP',
      templateId: rack.id,
      placements: [
        newPlacement('p-sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        { ...newPlacement('p-srv1', repeatableServer.id, 'SRV1', { kind: 'rack', position: 5, face: 'front' }), repeat: 2 },
      ],
    });

    const renderInstance = (design: RackDesign, placementId: string) =>
      renderToStaticMarkup(
        <DesignInspector
          lib={lib}
          design={design}
          editor={noopEditor}
          placementId={placementId}
          onSelectPlacement={() => {}}
          tab="placement"
          onTabChange={() => {}}
          onSelectCable={() => {}}
          onError={() => {}}
        />,
      );

    expect(renderInstance(unpickedDesign, 'p-sw1')).toContain('Acme Edge Switch · 1RU · 300 W');

    const pickedDesign: RackDesign = {
      ...unpickedDesign,
      bomItems: { [sw.id]: swSku.id, [repeatableServer.id]: bladeSku.id },
    };
    const pickedSwHtml = renderInstance(pickedDesign, 'p-sw1');
    expect(pickedSwHtml).toContain('Acme Edge Switch · 1RU · 900 W');
    expect(pickedSwHtml).not.toContain('Acme Edge Switch · 1RU · 300 W');
    expect(renderInstance(pickedDesign, 'p-srv1')).toContain('Acme Compute Node ×2 · 2RU · 900 W');
  });
});
