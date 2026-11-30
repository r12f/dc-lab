import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { ItemVariant } from '../items/types';
import { Library } from '../library/library';
import { withCableSpecs, withOpticSpecs } from '../items/variants';
import { CABLE_SCHEMA, OPTIC_SCHEMA, type CableMedia, type OpticDefinition } from '../optics/types';
import { emptyProject } from '../project/types';
import { DevicesModule } from '../../features/devices/devices-module';
import { DesignInspector } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { toItemKey } from '../../features/items/item-key';
import { toKey as toOpticCatalogKey } from '../../features/optics/catalog-ref';
import { OpticsModule } from '../../features/optics/optics-module';
import { useAppStore } from '../../state/store';
import { SHIPPED_CATALOG } from './catalog-fixture';

const NOOP_DESIGN_EDITOR: DesignEditor = {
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

describe('vendor item spec overrides in catalog canvas drawings and Rack Designer Device Instance summary', () => {
  it('renders overridden power and weight on Devices and Optics & Cables canvas drawings while keeping Item type inspector fields at base specs', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      const switchTemplate = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
      const sw = { ...switchTemplate.build('acme-edge-switch'), name: 'Acme Edge Switch' };
      const optic: OpticDefinition = {
        schema: OPTIC_SCHEMA,
        id: 'acme-800g-dr8',
        name: 'Acme 800G OSFP DR8',
        formFactor: 'OSFP',
        reach: 'DR8',
        reachM: 500,
        speedGbps: 800,
        packaging: 'module',
        fiberConnector: 'MPO-12',
        powerW: 14,
      };
      const cable: CableMedia = {
        schema: CABLE_SCHEMA,
        id: 'acme-aec-800g',
        name: 'Acme 800G OSFP AEC',
        type: 'aec',
        speedGbps: 800,
        powerWPerEnd: 3.5,
        maxLengthM: 5,
        color: '#0ea5e9',
        mapping: 'straight',
        ends: {
          a: { count: 1, connector: 'OSFP' },
          b: { count: 1, connector: 'OSFP' },
        },
      };

      const deviceSku: ItemVariant = {
        id: 'acme-sku-100',
        name: 'Acme SKU-100',
        target: 'device',
        itemId: sw.id,
        vendor: 'Acme',
        model: 'SKU-100',
        properties: {},
        specs: { typicalW: 900, maxW: 1200, weightKg: 25 },
      };
      const opticSku: ItemVariant = {
        id: 'acme-opt-100',
        name: 'Acme OPT-100',
        target: 'optic',
        itemId: optic.id,
        vendor: 'Acme',
        model: 'OPT-100',
        properties: {},
        specs: { typicalW: 20 },
      };
      const cableSku: ItemVariant = {
        id: 'acme-aec-100',
        name: 'Acme AEC-100',
        target: 'cable',
        itemId: cable.id,
        vendor: 'Acme',
        model: 'AEC-100',
        properties: {},
        specs: { typicalW: 5 },
      };

      const project = {
        ...emptyProject(),
        devices: [sw],
        optics: [optic],
        cableMedia: [cable],
        variants: [deviceSku, opticSku, cableSku],
      };

      useAppStore.setState({
        project,
        selected: {
          devices: sw.id,
          racks: undefined,
          optics: toOpticCatalogKey({ catalog: 'optic', id: optic.id }),
          designer: undefined,
          layout: undefined,
          topo: undefined,
        },
      });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      // Base item type selected: canvas renders item type specs (300 W typ / 500 W max · 10 kg; 14 W)
      const baseDeviceHtml = renderToStaticMarkup(<DevicesModule />);
      expect(baseDeviceHtml).toContain('Switch · 1RU · 300 W typ / 500 W max · 10 kg · 2x PSU C14');

      const baseOpticHtml = renderToStaticMarkup(<OpticsModule />);
      expect(baseOpticHtml).toContain('Pluggable module · 14 W · 500 m');

      // Vendor SKU selected in Devices: canvas drawing shows 900 W typ / 1.20 kW max · 25 kg while inherited placeholders still show 300 / 500 / 10
      useAppStore.getState().select('devices', toItemKey(deviceSku.id));
      Object.assign(initial, { selected: useAppStore.getState().selected });
      const skuDeviceHtml = renderToStaticMarkup(<DevicesModule />);
      expect(skuDeviceHtml).toContain('Switch · 1RU · 900 W typ / 1.20 kW max · 25 kg · 2x PSU C14');
      expect(skuDeviceHtml).not.toContain('300 W typ / 500 W max · 10 kg');
      expect(skuDeviceHtml).toContain('placeholder="300 (item type)"');

      // Vendor SKU selected on optic in Optics & Cables: canvas drawing shows 20 W
      useAppStore.getState().select('optics', toItemKey(opticSku.id));
      Object.assign(initial, { selected: useAppStore.getState().selected });
      const skuOpticHtml = renderToStaticMarkup(<OpticsModule />);
      expect(skuOpticHtml).toContain('Pluggable module · 20 W · 500 m');
      expect(skuOpticHtml).not.toContain('Pluggable module · 14 W · 500 m');
      expect(skuOpticHtml).toContain('placeholder="14 (item type)"');

      // Vendor SKU selected on active cable in Optics & Cables: canvas drawing shows 5 W per end
      useAppStore.getState().select('optics', toItemKey(cableSku.id));
      Object.assign(initial, { selected: useAppStore.getState().selected });
      const skuCableHtml = renderToStaticMarkup(<OpticsModule />);
      expect(skuCableHtml).toContain('5 W per end');
      expect(skuCableHtml).not.toContain('3.5 W per end');
      expect(skuCableHtml).toContain('placeholder="3.5 (item type)"');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('renders the selected BOM vendor SKU typical power (including Repeat count) in Rack Designer -> Device -> Instance', () => {
    const switchTemplate = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
    const sw = { ...switchTemplate.build('acme-edge-switch'), name: 'Acme Edge Switch' };
    const repeatableServer = {
      ...switchTemplate.build('acme-blade'),
      name: 'Acme Compute Node',
      category: 'server' as const,
      repeatable: true,
    };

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

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProject(),
      devices: [sw, repeatableServer],
      variants: [swSku, bladeSku],
    });

    const swPlacement = newPlacement('p-sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    const bladePlacement = {
      ...newPlacement('p-srv1', repeatableServer.id, 'SRV1', { kind: 'rack', position: 5, face: 'front' }),
      repeat: 2,
    };

    const unpickedDesign = {
      ...newDesign('d-cmp', 'Compute Rack', 'network-42ru-600'),
      abbr: 'CMP',
      placements: [swPlacement, bladePlacement],
    };

    const unpickedHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={unpickedDesign}
        editor={NOOP_DESIGN_EDITOR}
        placementId="p-sw1"
        onSelectPlacement={() => {}}
        tab="placement"
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(unpickedHtml).toContain('Acme Edge Switch · 1RU · 300 W');

    const pickedDesign = {
      ...unpickedDesign,
      bomItems: {
        [sw.id]: swSku.id,
        [repeatableServer.id]: bladeSku.id,
      },
    };

    const pickedSwHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={pickedDesign}
        editor={NOOP_DESIGN_EDITOR}
        placementId="p-sw1"
        onSelectPlacement={() => {}}
        tab="placement"
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(pickedSwHtml).toContain('Acme Edge Switch · 1RU · 900 W');
    expect(pickedSwHtml).not.toContain('Acme Edge Switch · 1RU · 300 W');

    const pickedBladeHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={pickedDesign}
        editor={NOOP_DESIGN_EDITOR}
        placementId="p-srv1"
        onSelectPlacement={() => {}}
        tab="placement"
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(pickedBladeHtml).toContain('Acme Compute Node ×2 · 2RU · 900 W');
  });

  it('handles 0 W overrides, unset active cable powerWPerEnd, and passive cable safety in withOpticSpecs and withCableSpecs', () => {
    const optic: OpticDefinition = {
      schema: OPTIC_SCHEMA,
      id: 'opt-1',
      name: 'Optic 1',
      formFactor: 'OSFP',
      reach: 'DR8',
      reachM: 500,
      speedGbps: 800,
      packaging: 'module',
      fiberConnector: 'MPO-12',
      powerW: 14,
    };
    const zeroOpticSku: ItemVariant = {
      id: 'opt-1-zero',
      name: 'Zero Optic',
      target: 'optic',
      itemId: optic.id,
      vendor: 'Acme',
      model: 'OPT-0',
      properties: {},
      specs: { typicalW: 0, weightKg: 0.08 },
    };
    expect(withOpticSpecs(optic, undefined)).toBe(optic);
    expect(withOpticSpecs(optic, zeroOpticSku)).toEqual({ ...optic, powerW: 0, weightKg: 0.08 });

    const unsetAec: CableMedia = {
      schema: CABLE_SCHEMA,
      id: 'aec-unset',
      name: 'Unset AEC',
      type: 'aec',
      speedGbps: 800,
      color: '#0ea5e9',
      mapping: 'straight',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    };
    const aecSku5W: ItemVariant = {
      id: 'aec-5w',
      name: 'AEC 5W',
      target: 'cable',
      itemId: unsetAec.id,
      vendor: 'Acme',
      model: 'AEC-5',
      properties: {},
      specs: { typicalW: 5 },
    };
    const aecSku0W: ItemVariant = { ...aecSku5W, id: 'aec-0w', specs: { typicalW: 0 } };
    expect(withCableSpecs(unsetAec, aecSku5W).powerWPerEnd).toBe(5);
    expect(withCableSpecs({ ...unsetAec, powerWPerEnd: 3.5 }, aecSku0W).powerWPerEnd).toBeUndefined();

    const passiveCable: CableMedia = { ...unsetAec, id: 'smf-1', type: 'fiber-sm' };
    expect(withCableSpecs(passiveCable, aecSku5W)).toBe(passiveCable);
  });
});
