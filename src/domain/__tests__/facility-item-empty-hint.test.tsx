import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { buildLayoutDerived } from '../layout/derived';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { CATALOG_DEVICE_FIXTURES } from './catalog-fixture';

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

const fixtureDevice = (id: string) => {
  const dev = CATALOG_DEVICE_FIXTURES.find((d) => d.id === id);
  if (!dev) throw new Error(`Missing fixture device ${id}`);
  return dev;
};

function renderFacilityInspector(
  devices: ReturnType<typeof fixtureDevice>[],
  facilities: ReturnType<typeof newFacility>[],
  selectedIds: string[],
): string {
  const layout = withColo(newLayout('dc-layout', 'New DC layout'), { facilities });
  const project = { ...emptyProject('Facility Hint Test'), devices, layouts: [layout] };
  const lib = new Library(BUILTIN_CATALOG, project);
  const designs = () => undefined;
  const derived = buildLayoutDerived(lib, designs, layout);
  return renderToStaticMarkup(
    <LayoutInspector
      lib={lib}
      designs={designs}
      layout={layout}
      derived={derived}
      coloId="colo-1"
      editor={noopLayoutEditor}
      selection={{ kind: 'facility', ids: selectedIds }}
      onSelect={() => {}}
    />,
  );
}

describe('DC Layout facility item selector empty-state guidance', () => {
  const pdu = newFacility('pdu-1', 'pdu', 200, 200, 'PDU 1');
  const pdu2 = newFacility('pdu-2', 'pdu', 200, 1200, 'PDU 2');
  const cooling = newFacility('cooling-1', 'cooling', 1600, 200, 'CRAH 1');
  const other = newFacility('other-1', 'other', 3000, 200, 'Facility 1');

  const rackPdu = fixtureDevice('pdu-vertical-3ph');
  const floorPdu = fixtureDevice('dc-pdu-floor');
  const chiller = fixtureDevice('chiller-in-row');
  const cdu = fixtureDevice('cdu-in-row-sidecar-110kw');

  it('explains the PDU (room-level) category when no room-level PDU device exists', () => {
    const html = renderFacilityInspector([], [pdu], [pdu.id]);
    expect(html).toContain('DC PDU item');
    expect(html).toContain('(none)');
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
  });

  it('keeps showing the PDU hint when the project only contains rack-level PDUs', () => {
    const html = renderFacilityInspector([rackPdu], [pdu], [pdu.id]);
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
    expect(html).not.toContain(rackPdu.name);
  });

  it('explains the Chiller or CDU categories when no cooling device exists', () => {
    const html = renderFacilityInspector([], [cooling], [cooling.id]);
    expect(html).toContain('Cooling item');
    expect(html).toContain('(none)');
    expect(html).toContain('No matching devices yet. Create a device in Devices with Category set to Chiller or CDU.');
  });

  it('hides the PDU hint once a room-level PDU exists, while still guiding cooling facilities', () => {
    const pduHtml = renderFacilityInspector([floorPdu], [pdu, cooling], [pdu.id]);
    expect(pduHtml).toContain(floorPdu.name);
    expect(pduHtml).not.toContain('No matching devices yet.');

    const coolingHtml = renderFacilityInspector([floorPdu], [pdu, cooling], [cooling.id]);
    expect(coolingHtml).toContain('No matching devices yet. Create a device in Devices with Category set to Chiller or CDU.');
  });

  it('hides the cooling hint when either a Chiller or a CDU device exists, while still guiding PDU facilities', () => {
    const chillerHtml = renderFacilityInspector([chiller], [pdu, cooling], [cooling.id]);
    expect(chillerHtml).toContain(chiller.name);
    expect(chillerHtml).not.toContain('No matching devices yet.');

    const cduHtml = renderFacilityInspector([cdu], [pdu, cooling], [cooling.id]);
    expect(cduHtml).toContain(cdu.name);
    expect(cduHtml).not.toContain('No matching devices yet.');

    const pduHtml = renderFacilityInspector([chiller, cdu], [pdu, cooling], [pdu.id]);
    expect(pduHtml).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');
  });

  it('shows the hint for multi-selected same-kind facilities and omits it for Other or mixed-kind selections', () => {
    const multiPduHtml = renderFacilityInspector([], [pdu, pdu2], [pdu.id, pdu2.id]);
    expect(multiPduHtml).toContain('No matching devices yet. Create a device in Devices with Category set to PDU (room-level).');

    const otherHtml = renderFacilityInspector([], [other], [other.id]);
    expect(otherHtml).not.toContain('No matching devices yet.');
    expect(otherHtml).not.toContain('DC PDU item');
    expect(otherHtml).not.toContain('Cooling item');

    const mixedHtml = renderFacilityInspector([], [pdu, cooling], [pdu.id, cooling.id]);
    expect(mixedHtml).not.toContain('No matching devices yet.');
    expect(mixedHtml).not.toContain('DC PDU item');
    expect(mixedHtml).not.toContain('Cooling item');
  });
});
