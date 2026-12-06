import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { newCable } from '../optics/factory';
import { normalizeCableForType } from '../optics/cable-types';
import { cableAssemblyPowerW, cablePowerWPerEnd } from '../items/variants';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { bomToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { parseVirtual } from '../topo/virtual';
import { topoHardware } from '../topo/hardware';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { CableInspector } from '../../features/optics/cable-inspector';
import { ItemVariantEditor } from '../../features/items/item-variant-editor';
import type { ItemVariantCommands } from '../../features/items/use-item-variants';
import { create } from 'zustand';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';

describe('Optics & Cables cable Type switching cleanup and passive cable ItemVariant power rules', () => {
  it('clears active powerWPerEnd, direct-attach speedGbps, and optical fiber counts when switching cable Type, and omits fiber connected summary on copper cables', () => {
    const aecCopy: CableMedia = {
      ...structuredClone(SHIPPED_CATALOG.cableMedia.find((c) => c.id === 'aec-800g')!),
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      powerWPerEnd: 10,
    };

    const asDac = normalizeCableForType({ ...aecCopy, type: 'copper-dac' });
    expect('powerWPerEnd' in asDac).toBe(false);
    expect(asDac.speedGbps).toBe(800);

    const asPower = normalizeCableForType({ ...asDac, type: 'power' });
    expect('powerWPerEnd' in asPower).toBe(false);
    expect('speedGbps' in asPower).toBe(false);

    // + New -> Cable starts as fiber-sm (LC, 2F) -> switched to DAC (OSFP)
    const created = newCable('new-cable');
    expect(created.fiberCount).toBe(2);
    expect(created.ends.a.fibers).toBe(2);

    const switchedDac = normalizeCableForType({
      ...created,
      type: 'copper-dac',
      ends: {
        a: { ...created.ends.a, connector: 'OSFP' },
        b: { ...created.ends.b, connector: 'OSFP' },
      },
    });
    expect('fiberCount' in switchedDac).toBe(false);
    expect('fibers' in switchedDac.ends.a).toBe(false);
    expect('fibers' in switchedDac.ends.b).toBe(false);
    expect(JSON.stringify(switchedDac)).not.toContain('fiberCount');
    expect(JSON.stringify(switchedDac)).not.toContain('"fibers"');

    const inspectorHtml = renderToStaticMarkup(
      <CableInspector cable={switchedDac} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(inspectorHtml).not.toContain('F connected');
    expect(inspectorHtml).not.toContain('Power per end W');
  });

  it('hides Power per end W on passive cable vendor Items while keeping it on active AEC/AOC cable Items and Optic Items', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const noopCommands: ItemVariantCommands = {
      add: () => '',
      duplicate: () => '',
      save: () => {},
      del: () => {},
      canDelete: () => true,
      isReadOnly: () => false,
    };

    const passiveDacVariant: ItemVariant = {
      id: 'dac-800g-acme',
      name: 'Acme DAC',
      target: 'cable',
      itemId: 'dac-800g',
      vendor: 'Acme',
      model: 'DAC-800',
      properties: {},
    };
    const passiveSmfVariant: ItemVariant = {
      ...passiveDacVariant,
      id: 'lc-smf-acme',
      itemId: 'lc-smf',
    };
    const activeAecVariant: ItemVariant = {
      ...passiveDacVariant,
      id: 'aec-800g-acme',
      itemId: 'aec-800g',
    };

    const dacHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={passiveDacVariant} itemTypeName="800G OSFP DAC" readOnly={false} commands={noopCommands} />,
    );
    const smfHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={passiveSmfVariant} itemTypeName="LC to LC SMF" readOnly={false} commands={noopCommands} />,
    );
    const aecHtml = renderToStaticMarkup(
      <ItemVariantEditor lib={lib} variant={activeAecVariant} itemTypeName="800G OSFP AEC" readOnly={false} commands={noopCommands} />,
    );

    expect(dacHtml).not.toContain('Power per end W');
    expect(smfHtml).not.toContain('Power per end W');
    expect(aecHtml).toContain('Power per end W');
  });

  it('never bills active power on passive cables in Rack Designer, DC Layout, or Topo Builder', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const aecCopy: CableMedia = {
      ...structuredClone(SHIPPED_CATALOG.cableMedia.find((c) => c.id === 'aec-800g')!),
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      powerWPerEnd: 10,
    };
    store.getState().upsert('cableMedia', aecCopy);
    store.getState().upsert('variants', {
      id: 'aec-800g-copy-sku',
      name: 'Acme SKU',
      target: 'cable',
      itemId: 'aec-800g-copy',
      vendor: 'Acme',
      model: 'SKU-1',
      specs: { typicalW: 12 },
      properties: {},
    });

    // Switch custom cable Type from AEC -> DAC in store
    store.getState().upsert('cableMedia', { ...aecCopy, type: 'copper-dac' });

    const savedCable = store.getState().project.cableMedia.find((c) => c.id === 'aec-800g-copy')!;
    const savedVariant = store.getState().project.variants.find((v) => v.id === 'aec-800g-copy-sku')!;
    expect(savedCable.powerWPerEnd).toBeUndefined();
    expect(savedVariant.specs?.typicalW).toBeUndefined();

    // Even if loaded from legacy JSON with stale powerWPerEnd / typicalW on a passive cable, domain power is 0 W
    const stalePassiveCable: CableMedia = { ...aecCopy, type: 'copper-dac', powerWPerEnd: 10 };
    const staleVariant: ItemVariant = { ...savedVariant, specs: { typicalW: 12 } };
    expect(cablePowerWPerEnd(staleVariant, stalePassiveCable)).toBe(0);
    expect(cableAssemblyPowerW(staleVariant, stalePassiveCable)).toBe(0);

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      cableMedia: [stalePassiveCable],
      variants: [staleVariant],
    });

    // 1. Rack Designer metrics & BOM
    const d1 = newDesign('d1', 'Rack 1', 'network-42ru-600');
    const sw1 = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' });
    const sw2 = newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 12, face: 'front' });
    sw1.portSettings['osfp/1'] = { reach: 'DAC', cableId: stalePassiveCable.id };
    sw2.portSettings['osfp/1'] = { reach: 'DAC', cableId: stalePassiveCable.id };
    d1.placements.push(sw1, sw2);
    d1.bomItems = { [stalePassiveCable.id]: staleVariant.id };
    d1.cables.push({
      id: 'run1',
      mediaId: stalePassiveCable.id,
      lengthM: 3,
      quantity: 1,
      route: 'left',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    });

    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    expect(computeRackMetrics(lib, d1).typicalW).toBe(swDef.power.typicalW * 2);
    const rackBom = buildRackBom(lib, d1);
    const cableBomLine = rackBom.find((l) => l.itemTypeId === stalePassiveCable.id)!;
    expect(cableBomLine.unitW).toBe(0);
    expect(bomToCsv(rackBom)).toContain('800G OSFP AEC (copy) 3 m,Cable,Acme SKU-1,1,,0,0');

    // 2. DC Layout metrics & BOM
    const layout = newLayout('dc1', 'DC 1');
    layout.colos[0]!.rows = [{ id: 'row1', name: 'Row 1', tileCount: 4, tileWidthMm: 600, tileDepthMm: 1000, powerBudgetKw: 50, frontFacing: 'east' }];
    layout.colos[0]!.sequence = ['row1'];
    layout.assignments = [{ id: 'a1', rowId: 'row1', startTile: 0, designId: 'd1', label: 'R1' }];
    layout.bomItems = { [stalePassiveCable.id]: staleVariant.id };
    const designs = (id: string) => (id === 'd1' ? d1 : undefined);
    expect(computeDcMetrics(lib, designs, layout).typicalW).toBe(swDef.power.typicalW * 2);
    const dcCableLine = buildDcBom(lib, designs, layout).find((l) => l.itemTypeId === stalePassiveCable.id)!;
    expect(dcCableLine.unitW).toBe(0);

    // 3. Topo Builder BOM & CSV
    const topo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: switch-64x800g-osfp, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: switch-64x800g-osfp, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g-copy }
`);
    const topoBom = estimateTopoBom(lib, topo, { items: { [stalePassiveCable.id]: staleVariant.id } }, topoHardware(lib, topo));
    expect(topoBom.cableBom[0].unitW).toBe(0);
    expect(topoBom.cableBom[0].totalW).toBe(0);
    expect(unifiedTopoBomToCsv(lib, topoBom)).toContain('800G OSFP AEC (copy),Cable,Acme SKU-1,1,a-b 1,0,0');
  });
});
