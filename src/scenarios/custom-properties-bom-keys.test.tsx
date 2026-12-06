import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { bomColumns, SI_HEADER } from '../domain/bom/columns';
import { bomToCsv, bomTreeToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree } from '../domain/bom/rack-bom-tree';
import { newPlacement } from '../domain/design/placement';
import { genericVariantId } from '../domain/items/types';
import { assignTiles } from '../domain/layout/assign';
import { newLayout } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import { parseOpenedFile } from '../domain/project/serializer';
import { newPropertyDef } from '../domain/properties/properties';
import type { PropertyDef } from '../domain/properties/types';
import { deviceBomToCsv, estimateTopoBom, topoBomColumns, unifiedTopoBomToCsv } from '../domain/topo/bom';
import { parseVirtual } from '../domain/topo/virtual';
import { DesignerModule } from '../features/designer/designer-module';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { RacksModule } from '../features/racks/racks-module';
import { TopoBomPane } from '../features/topo/topo-bom';
import * as downloadMod from '../io/download';
import { device, library, portGroup, project, rackDesign } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { clickButton, renderModule, setCheckbox, setInputValue } from '../test/ui';
import { BomTable, bomColumnsToCsv } from '../ui/bom-table';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Custom properties Property N allocation and colliding BOM column React keys', () => {
  it('assigns non-colliding Property N names in racks.right.custom-properties after deleting or renaming and exports distinct BOM columns', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const view = await renderModule(<RacksModule />, {
      project: project(),
      tab: 'racks',
      selected: { racks: 'network-42ru-600' },
    });

    const findFieldInputs = (labelText: string, scope: FakeElement = view.container) => {
      const hits: FakeElement[] = [];
      for (const lbl of scope.queryAll((el) => el.tagName === 'LABEL')) {
        const span = lbl.queryAll((el) => el.tagName === 'SPAN')[0];
        if (span?.textContent.trim() === labelText) {
          const ctrl = lbl.queryAll((el) => el.tagName === 'INPUT' || el.tagName === 'SELECT')[0];
          if (ctrl) hits.push(ctrl);
        }
      }
      return hits;
    };

    clickButton(view.container, '+ Property');
    clickButton(view.container, '+ Property');
    expect(view.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 1', 'Property 2']);

    clickButton(view.container.queryAll((el) => el.classList.contains('subcard'))[0]!, 'Delete property');
    clickButton(view.container, '+ Property');
    expect(view.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 2', 'Property 3']);
    expect(view.getState().project.propertyDefs.map((d) => d.id)).toEqual(['property-2', 'property-3']);

    setInputValue(
      findFieldInputs('Name', view.container.queryAll((el) => el.classList.contains('subcard'))[1]!)[0]!,
      'Property 4',
    );
    clickButton(view.container, '+ Property');
    expect(view.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 2', 'Property 4', 'Property 3']);
    clickButton(view.container, '+ Property');
    expect(view.getState().project.propertyDefs.map((d) => d.name)).toEqual([
      'Property 2',
      'Property 4',
      'Property 3',
      'Property 5',
    ]);

    clickButton(view.container.queryAll((el) => el.classList.contains('subcard'))[3]!, 'Delete property');
    clickButton(view.container.queryAll((el) => el.classList.contains('subcard'))[1]!, 'Delete property');
    expect(view.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 2', 'Property 3']);

    const cards = view.container.queryAll((el) => el.classList.contains('subcard'));
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      const bomCb = card
        .queryAll((el) => el.tagName === 'LABEL')
        .find((l) => l.textContent.trim() === 'Show in BOM')!
        .queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
      setCheckbox(bomCb, true);
    }
    clickButton(view.container, 'Done');

    const prop2Inputs = findFieldInputs('Property 2 · BOM');
    const prop3Inputs = findFieldInputs('Property 3 · BOM');
    expect(prop2Inputs).toHaveLength(1);
    expect(prop3Inputs).toHaveLength(1);
    setInputValue(prop2Inputs[0]!, 'Alpha');
    setInputValue(prop3Inputs[0]!, 'Beta');

    view.rerender(<DesignerModule />);
    clickButton(view.container, '+ New');
    clickButton(view.container, 'Create');

    const bomTable = view.container.queryAll((el) => el.tagName === 'TABLE' && el.classList.contains('bom-tree'))[0]!;
    const headers = bomTable.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent.trim());
    expect(headers).toEqual([
      'Item',
      'Category',
      'Vendor / Model (PN)',
      'Property 2',
      'Property 3',
      'Qty',
      'SI may adjust',
      'Total W',
    ]);

    clickButton(bomTable.parentNode as FakeElement, 'Export CSV');
    expect(downloads).toHaveLength(1);
    const csvLines = downloads[0]!.text.split(/\r?\n/);
    expect(csvLines[0]).toBe(
      'Level,Item,Category,Vendor / Model (PN),Property 2,Property 3,Qty,SI may adjust,Unit W,Total W,Notes',
    );
    expect(csvLines[2]).toBe('1,Network Rack 42RU,Network rack,Generic Network Rack 42RU,Alpha,Beta,1,,0,0,');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('renders all BOM tables without React duplicate-key errors or column hijacking when custom property names collide', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const collidingDefs: PropertyDef[] = [
      { ...newPropertyDef('prop-dup-a', 'Property 2', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-dup-b', 'Property 2', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-qty', 'Qty', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-si', SI_HEADER, ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-pn', 'Vendor / Model (PN)', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-tw', 'Total W', ['device', 'rack', 'optic', 'cable']), showInBom: true },
    ];

    const sw = device({
      id: 'sw-64-coll',
      name: '64x800G OSFP Switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const rackId = 'network-42ru-600';
    const cableId = BUILTIN_CATALOG.cableMedia.find(
      (c) =>
        c.ends.a.connector === 'OSFP' &&
        c.ends.a.count === 1 &&
        c.ends.b.connector === 'OSFP' &&
        c.ends.b.count === 1 &&
        (!c.speedGbps || c.speedGbps === 800),
    )!.id;

    const proj = project({
      name: 'Collision Test',
      devices: [sw],
      propertyDefs: collidingDefs,
      variants: [
        {
          id: genericVariantId(sw.id),
          name: `Generic ${sw.name}`,
          target: 'device',
          itemId: sw.id,
          vendor: 'Generic',
          model: sw.name,
          properties: {
            'prop-dup-a': 'SwA',
            'prop-dup-b': 'SwB',
            'prop-qty': 'Batch-9',
            'prop-si': 'NoChange',
            'prop-pn': 'SwAlias',
            'prop-tw': 'Tier-W',
          },
        },
      ],
      builtinProperties: {
        [genericVariantId(rackId)]: {
          'prop-dup-a': 'Alpha',
          'prop-dup-b': 'Beta',
          'prop-qty': 'RackLot-7',
          'prop-si': 'Locked',
          'prop-pn': 'RackAlias',
          'prop-tw': 'Rated-A',
        },
        [genericVariantId(cableId)]: {
          'prop-dup-a': 'CabA',
          'prop-dup-b': 'CabB',
          'prop-qty': 'Reel-3',
          'prop-si': 'FixedLen',
          'prop-pn': 'CabAlias',
          'prop-tw': 'Passive',
        },
      },
    });

    const lib = library(proj);
    const design = rackDesign({
      id: 'd1',
      name: 'Rack 1',
      templateId: rackId,
      placements: [newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === design.id ? design : undefined);
    const rowAdded = addRowAfter(newLayout('lay-1', 'DC 1'));
    const rowId = rowAdded.layout.colos[0]!.rows[0]!.id;
    const layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId, tile: 0 }], design.id).layout;

    const topoSrc = `schema: dc-lab/topology@1
name: t1
device_set_groups:
  leaf:
    role: tor
    count: 4
    device_type: ${sw.id}
    ports:
      down: osfp{1-2}
  peer:
    role: spine
    count: 2
    device_type: ${sw.id}
    ports:
      up: osfp{1-4}
topo:
  - name: fabric
    from: { group: leaf, ports: down }
    to: { group: peer, ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: ${cableId}
`;
    const vTopo = parseVirtual(topoSrc);

    const tCols = topoBomColumns(collidingDefs);
    expect(tCols.map((c) => c.header)).toEqual([
      'Item',
      'Category',
      'Vendor / Model (PN)',
      'Property 2',
      'Property 2',
      'Qty',
      SI_HEADER,
      'Vendor / Model (PN)',
      'Total W',
      'Qty',
      'Derivation',
      'Power/pcs',
      'Total W',
    ]);

    const tBom = estimateTopoBom(lib, vTopo, {});
    const devCsvLines = deviceBomToCsv(tBom.lines, collidingDefs).split(/\r?\n/);
    expect(devCsvLines[1]).toContain(',SwA,SwB,Batch-9,NoChange,SwAlias,Tier-W,6,');
    expect(unifiedTopoBomToCsv(lib, tBom, collidingDefs)).toContain(',CabA,CabB,Reel-3,FixedLen,CabAlias,Passive,');
    expect(bomColumnsToCsv(tBom.lines, tCols)).toBe(deviceBomToCsv(tBom.lines, collidingDefs));

    const rackBom = buildRackBom(lib, design);
    const view = await renderModule(
      <div>
        <div className="designer-summary">
          <RackSummaryPanel lib={lib} design={design} onPick={() => {}} onSiAdjustable={() => {}} />
        </div>
        <div className="flat-bom">
          <BomTable lines={rackBom} filename="flat" itemsOf={(id) => lib.variants.of(id)} onPick={() => {}} />
        </div>
        <div className="dc-summary">
          <DcSummaryPanel lib={lib} designs={designs} layout={layout} />
        </div>
        <div className="topo-summary">
          <TopoBomPane lib={lib} topo={vTopo} settings={{}} onChange={() => {}} filename="t1" />
        </div>
      </div>,
      { project: { ...proj, rackDesigns: [design], layouts: [layout] } },
    );

    expect(consoleErrorSpy).not.toHaveBeenCalled();

    const designerWrap = view.container.queryAll((el) => el.classList.contains('designer-summary'))[0]!;
    const rackFrameRow = designerWrap
      .queryAll((el) => el.tagName === 'TR')
      .find((tr) => tr.textContent.includes('Rack frame'))!;
    expect(rackFrameRow.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
    for (const token of ['Alpha', 'Beta', 'RackLot-7', 'Locked', 'RackAlias', 'Rated-A']) {
      expect(rackFrameRow.textContent).toContain(token);
    }

    const flatWrap = view.container.queryAll((el) => el.classList.contains('flat-bom'))[0]!;
    for (const tr of flatWrap.queryAll((el) => el.tagName === 'TBODY')[0]!.queryAll((el) => el.tagName === 'TR')) {
      expect(tr.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
    }

    expect(bomTreeToCsv(buildRackBomTree(lib, design)!, collidingDefs)).toContain(
      ',Alpha,Beta,RackLot-7,Locked,RackAlias,Rated-A,1,,0,0,',
    );
    expect(bomToCsv(rackBom, collidingDefs)).toContain(',SwA,SwB,Batch-9,NoChange,SwAlias,Tier-W,1,');
    expect(bomColumns(collidingDefs).filter((c) => c.header === 'Property 2')).toHaveLength(2);

    const legacyDeviceJson = JSON.stringify({
      ...sw,
      id: 'custom-legacy-sw',
      properties: { 'property-1': 'One', property_1: 'Two' },
    });
    const opened = parseOpenedFile(legacyDeviceJson);
    expect(opened.project.propertyDefs.map((d) => d.name)).toEqual(['Property 1', 'Property 1 2']);
  });
});
