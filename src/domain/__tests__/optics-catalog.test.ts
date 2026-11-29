import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS, SHIPPED_CATALOG } from './catalog-fixture';
import {
  connectorMismatch,
  newOptic,
  pigtailFiberMismatch,
  withOpticReach,
  withPackaging,
  withPigtail,
} from '../optics/factory';
import { compatibleCables, cablesPerPort } from '../ports/optic-match';
import { parseVirtual } from '../topo/virtual';
import { compatibleLinkCables, hardwareProblems } from '../topo/hardware';
import { normalizeProject } from '../project/serializer';
import { buildRackBom } from '../bom/rack-bom';
import { bomToCsv } from '../bom/csv';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { PropertyDef } from '../properties/types';
import { OpticInspector } from '../../features/optics/optic-inspector';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
const osfp = lib.devices.get('switch-64x800g-osfp')!.ports.find((g) => g.id === 'osfp')!;

describe('optics catalog', () => {
  it('every built-in optic declares packaging and has zero reach/connector/leg mismatches', () => {
    expect(lib.optics.items().every((o) => o.packaging === 'module' || o.packaging === 'pigtail')).toBe(true);
    for (const o of SHIPPED_CATALOG.optics) {
      expect(connectorMismatch(o), `${o.id} (${o.reach} / ${o.fiberConnector})`).toBeUndefined();
      expect(pigtailFiberMismatch(o), o.id).toBeUndefined();
    }
  });

  it('newOptic("pigtail"), withPackaging("pigtail"), and withOpticReach derive matching legs, connector, gender, and SMF/MMF fiber', () => {
    // 1. `+ New -> Pigtail optic` starts at `DR8` -> `1 x MPO-16`, `female`, `fiber-sm` with zero mismatch warnings:
    const created = newOptic('new-pigtail-optic', 'pigtail');
    expect(created).toMatchObject({
      packaging: 'pigtail',
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      pigtail: {
        count: 1,
        connector: 'MPO-16',
        fiberType: 'fiber-sm',
        lengthM: 1,
        gender: 'female',
      },
    });
    expect(connectorMismatch(created)).toBeUndefined();
    expect(pigtailFiberMismatch(created)).toBeUndefined();

    // 2. Switching existing modules (`800G OSFP 2xDR4+ IHS`, `400G QSFP-DD FR4`, `800G OSFP SR8`) to `pigtail` preserves/derives all fields:
    const dr4Plus = lib.optics.get('osfp-800g-2xdr4-ihs')!;
    const dr4Pigtail = withPackaging({ ...dr4Plus, id: 'dr4-copy' }, 'pigtail');
    expect(dr4Pigtail.fiberConnector).toBe('2x MPO-12');
    expect(dr4Pigtail.pigtail).toEqual({
      count: 2,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'female',
    });
    expect(connectorMismatch(dr4Pigtail)).toBeUndefined();
    expect(pigtailFiberMismatch(dr4Pigtail)).toBeUndefined();

    const fr4 = lib.optics.get('qsfpdd-400g-fr4')!;
    const fr4Pigtail = withPackaging({ ...fr4, id: 'fr4-copy' }, 'pigtail');
    expect(fr4Pigtail.fiberConnector).toBe('LC');
    expect(fr4Pigtail.pigtail).toEqual({
      count: 1,
      connector: 'LC',
      fiberType: 'fiber-sm',
      lengthM: 1,
    });
    expect(fr4Pigtail.pigtail?.gender).toBeUndefined();
    expect(connectorMismatch(fr4Pigtail)).toBeUndefined();
    expect(pigtailFiberMismatch(fr4Pigtail)).toBeUndefined();

    const sr8 = lib.optics.get('osfp-800g-sr8-ihs') ?? {
      ...newOptic('sr8-mod', 'module'),
      heatSink: 'IHS' as const,
      reach: 'SR8',
      fiberConnector: 'MPO-16',
    };
    const sr8Pigtail = withPackaging({ ...sr8, id: 'sr8-copy' }, 'pigtail');
    expect(sr8Pigtail.fiberConnector).toBe('MPO-16');
    expect(sr8Pigtail.pigtail).toEqual({
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 1,
      gender: 'female',
    });

    // 3. Editing `Reach` on a pigtail optic updates leg count, connector, gender, and SMF/MMF fiber type:
    const as2xDr4 = withOpticReach({ ...created, pigtail: { ...created.pigtail!, lengthM: 2.5 } }, '2xDR4+');
    expect(as2xDr4.fiberConnector).toBe('2x MPO-12');
    expect(as2xDr4.pigtail).toEqual({
      count: 2,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 2.5,
      gender: 'female',
    });

    const asFr4 = withOpticReach(as2xDr4, 'FR4');
    expect(asFr4.fiberConnector).toBe('LC');
    expect(asFr4.pigtail).toEqual({
      count: 1,
      connector: 'LC',
      fiberType: 'fiber-sm',
      lengthM: 2.5,
    });

    const asSr8 = withOpticReach(asFr4, 'SR8');
    expect(asSr8.fiberConnector).toBe('MPO-16');
    expect(asSr8.pigtail).toEqual({
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 2.5,
      gender: 'female',
    });

    // Partial/unknown reach edits do not overwrite pigtail fields mid-typing:
    const midType = withOpticReach(asSr8, 'S');
    expect(midType.pigtail).toEqual(asSr8.pigtail);
  });

  it('flags pigtail connector, leg-count, and fiber-type contradictions in OpticInspector and Topo Builder', () => {
    const base = { ...newOptic('pt-ihs', 'pigtail'), heatSink: 'IHS' as const };

    // 1. `DR8` with `MPO-12`:
    const badConn = withPigtail(base, { count: 1, connector: 'MPO-12', fiberType: 'fiber-sm', lengthM: 1, gender: 'female' });
    expect(connectorMismatch(badConn)).toBe('DR8 uses MPO-16, not MPO-12.');
    const badConnHtml = renderToStaticMarkup(
      createElement(OpticInspector, { optic: badConn, readOnly: false, onChange: () => {}, onDuplicate: () => {} }),
    );
    expect(badConnHtml).toContain('DR8 uses MPO-16, not MPO-12.');

    // 2. `2xDR4+` with `1` leg (`MPO-12` instead of `2x MPO-12`):
    const badLegs = withPigtail(withOpticReach(base, '2xDR4+'), {
      count: 1,
      connector: 'MPO-12',
      fiberType: 'fiber-sm',
      lengthM: 1,
      gender: 'female',
    });
    expect(connectorMismatch(badLegs)).toBe('2xDR4+ uses 2 legs (2x MPO-8/12), not 1 (MPO-12).');
    const badLegsHtml = renderToStaticMarkup(
      createElement(OpticInspector, { optic: badLegs, readOnly: false, onChange: () => {}, onDuplicate: () => {} }),
    );
    expect(badLegsHtml).toContain('2xDR4+ uses 2 legs (2x MPO-8/12), not 1 (MPO-12).');

    // 3. `SR8` MMF reach with `Single-mode` pigtail fiber:
    const sr8Good = withPigtail(withOpticReach(base, 'SR8'), {
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 1,
      gender: 'male',
    });
    const sr8BadFiber = withPigtail(sr8Good, { ...sr8Good.pigtail!, fiberType: 'fiber-sm' });
    expect(pigtailFiberMismatch(sr8BadFiber)).toBe('SR8 uses Multimode (MMF) fiber, not Single-mode (SMF).');

    const badFiberHtml = renderToStaticMarkup(
      createElement(OpticInspector, { optic: sr8BadFiber, readOnly: false, onChange: () => {}, onDuplicate: () => {} }),
    );
    expect(badFiberHtml).toContain('SR8 uses Multimode (MMF) fiber, not Single-mode (SMF).');

    // Valid `SR8` MMF pigtail matches `mpo16-mmf` cleanly in Topo Builder, whereas mismatched `fiber-sm` matches 0 cables AND surfaces a clear problem!
    const topoGoodLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), optics: [sr8Good] });
    const topoBadLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), optics: [sr8BadFiber] });
    const sr8Topo = parseVirtual(`device_set_groups:
  a:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: osfp1, optic: pt-ihs }
  b:
    role: spine
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      p: { ports: osfp1, optic: pt-ihs }
topo:
  - { name: a-b, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(hardwareProblems(topoGoodLib, sr8Topo)).toEqual([]);
    expect(compatibleLinkCables(topoGoodLib, sr8Topo, sr8Topo.links[0]).map((c) => c.id)).toContain('mpo16-mmf');

    expect(compatibleCables(topoBadLib, osfp, sr8BadFiber)).toEqual([]);
    expect(compatibleLinkCables(topoBadLib, sr8Topo, sr8Topo.links[0])).toEqual([]);
    expect(hardwareProblems(topoBadLib, sr8Topo).map((p) => p.message)).toContain(
      'group a: pool p: New pigtail optic: SR8 uses Multimode (MMF) fiber, not Single-mode (SMF)',
    );
  });

  it('pigtail keeps fiberConnector in sync with its legs', () => {
    const o = withPigtail(newOptic('x', 'pigtail'), { count: 2, connector: 'LC', fiberType: 'fiber-sm', lengthM: 2 });
    expect(o.fiberConnector).toBe('2x LC');
    expect(withPackaging(o, 'module').pigtail).toBeUndefined();
  });

  it('pigtail optic: cables match the end connector and count per leg', () => {
    // Test-local pigtail optic (none ships): 2 MPO-12 SMF legs.
    const p = withPigtail({ ...newOptic('pt', 'pigtail'), formFactor: 'OSFP', speedGbps: 800, reach: '2xDR4' },
      { count: 2, connector: 'MPO-12', fiberType: 'fiber-sm', lengthM: 1 });
    expect(compatibleCables(lib, osfp, p).every((c) => c.type === 'fiber-sm' && [c.ends.a.connector, c.ends.b.connector].some((x) => /MPO-(8|12)/.test(x)))).toBe(true);
    expect(cablesPerPort(osfp, p)).toBe(2);
  });

  it('legacy optics become modules', () => {
    const p = normalizeProject({ optics: [{ id: 'o', formFactor: 'OSFP', reach: 'DR8', speedGbps: 800 }] });
    expect(p.optics[0].packaging).toBe('module');
  });

  it('optic and cable custom properties show on their BOM lines', () => {
    const def: PropertyDef = { id: 'mfg', name: 'MFG', appliesTo: ['optic', 'cable'], type: 'text', showInBom: true };
    const l = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject(), [], { 'osfp-800g-2xdr4-ihs': { mfg: 'Acme' }, 'mpo12-smf': { mfg: 'FiberCo' } });
    const d = newDesign('d', 'D', 'network-42ru-600');
    const pl = newPlacement('p', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' });
    pl.groupSettings = { osfp: { mode: '2x400G', reach: '2xDR4', opticId: 'osfp-800g-2xdr4-ihs', cableId: 'mpo12-smf' } };
    d.placements.push(pl);
    const csv = bomToCsv(buildRackBom(l, d), [def]);
    expect(csv).toMatch(/800G OSFP 2xDR4\+ IHS,Optic,[^\n]*,Acme,64,/);
    expect(csv).toMatch(/MPO-12[^\n]*,Cable,[^\n]*,FiberCo,128,/);
  });
});
