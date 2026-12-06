import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import * as facilityLoadMod from '../layout/facility-load';
import { facilityCapacityKw } from '../layout/facility-load';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { bomToCsv } from '../bom/csv';
import { newFacility, newLayout, withColo } from '../layout/factory';
import type { DcLayout, Facility } from '../layout/types';
import { ElementPanel } from '../../features/layout/element-panel';
import { FacilityLinksForm } from '../../features/layout/feeds-form';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';

const noopLayoutEditor: LayoutEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
};

describe('DC Layout facility Kind transitions, item/link cleanup, and Other inspector rendering', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
  const cduSidecar = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.category === 'cdu' && (d.cooling?.capacityKw ?? 0) > 0)!;
  const floorPdu = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.category === 'dc-pdu')!;
  const designs = () => undefined;

  function makeTestLayout(facility: Facility): DcLayout {
    return withColo(newLayout('dc-1', 'New DC layout'), {
      rows: [{ id: 'r1', name: 'Row 1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
      aisles: [{ id: 'h1', kind: 'hot', widthMm: 1200 }],
      sequence: ['h1', 'r1'],
      facilities: [facility],
    });
  }

  it('normalizes facility deviceId, rowIds, and aisleIds when switching between cooling, pdu, and other', () => {
    const normalize = (facilityLoadMod as unknown as {
      normalizeFacilityForKind?: (lib: Library, f: Facility) => Facility;
    }).normalizeFacilityForKind;
    expect(typeof normalize).toBe('function');

    const coolingFac: Facility = {
      ...newFacility('f1', 'cooling', 0, 0),
      name: 'CRAH',
      deviceId: cduSidecar.id,
      aisleIds: ['h1'],
    };

    // Cooling -> PDU clears incompatible CDU deviceId and aisleIds
    const asPdu = normalize!(lib, { ...coolingFac, kind: 'pdu' });
    expect(asPdu.deviceId).toBeUndefined();
    expect(asPdu.aisleIds).toBeUndefined();
    expect(asPdu.rowIds).toBeUndefined();

    // PDU with valid floor PDU + rowIds stays intact when normalized as pdu, and clears when switched to cooling or other
    const pduFac: Facility = {
      ...asPdu,
      deviceId: floorPdu.id,
      rowIds: ['r1'],
    };
    expect(normalize!(lib, pduFac)).toEqual(pduFac);

    const asCooling = normalize!(lib, { ...pduFac, kind: 'cooling' });
    expect(asCooling.deviceId).toBeUndefined();
    expect(asCooling.rowIds).toBeUndefined();

    const asOther = normalize!(lib, { ...pduFac, kind: 'other', aisleIds: ['h1'] });
    expect(asOther.deviceId).toBeUndefined();
    expect(asOther.rowIds).toBeUndefined();
    expect(asOther.aisleIds).toBeUndefined();
  });

  it('ignores incompatible or Other-kind facility deviceId in facilityCapacityKw, computeDcMetrics, and buildDcBom', () => {
    const cduInPdu: Facility = {
      ...newFacility('f1', 'pdu', 0, 0),
      name: 'CRAH',
      deviceId: cduSidecar.id,
    };
    const cduInOther: Facility = {
      ...newFacility('f2', 'other', 1000, 0),
      name: 'Zone-1',
      deviceId: cduSidecar.id,
    };
    const pduInCooling: Facility = {
      ...newFacility('f3', 'cooling', 2000, 0),
      name: 'Cool-1',
      deviceId: floorPdu.id,
    };

    const layout: DcLayout = withColo(makeTestLayout(cduInPdu), {
      facilities: [cduInPdu, cduInOther, pduInCooling],
    });

    expect(facilityCapacityKw(lib, cduInPdu)).toBeUndefined();
    expect(facilityCapacityKw(lib, cduInOther)).toBeUndefined();
    expect(facilityCapacityKw(lib, pduInCooling)).toBeUndefined();

    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.typicalW).toBe(0);
    expect(metrics.maxW).toBe(0);
    expect(metrics.weightKg).toBe(0);

    const bomGroups = buildDcBomGroups(lib, designs, layout);
    expect(bomGroups.dc.facilities).toEqual([]);
    const csv = bomToCsv(buildDcBom(lib, designs, layout));
    expect(csv).not.toContain(cduSidecar.name);
    expect(csv).not.toContain(floorPdu.name);
  });

  it('hides Serves hot aisles and Feeds rows on Other facilities in ElementPanel and FacilityLinksForm', () => {
    const otherFac: Facility = {
      ...newFacility('f-other', 'other', 0, 0),
      name: 'Storage Zone',
      aisleIds: ['h1'],
      rowIds: ['r1'],
    };
    const layout = makeTestLayout(otherFac);

    const panelHtml = renderToStaticMarkup(
      <ElementPanel
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['f-other'] }}
        onSelect={() => {}}
      />,
    );
    expect(panelHtml).not.toContain('Serves hot aisles');
    expect(panelHtml).not.toContain('Feeds rows');
    expect(panelHtml).not.toContain('DC PDU item');
    expect(panelHtml).not.toContain('Cooling item');

    const linksHtml = renderToStaticMarkup(
      <FacilityLinksForm lib={lib} designs={designs} layout={layout} facility={otherFac} editor={noopLayoutEditor} />,
    );
    expect(linksHtml).toBe('');
  });
});
