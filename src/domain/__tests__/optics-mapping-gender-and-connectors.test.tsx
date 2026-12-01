import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { applicableCables, endFits } from '../design/cable-assign';
import { cableIssues } from '../design/connectors';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { traceTopology } from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { isFiberShuffle, normalizeCableForType } from '../optics/cable-types';
import {
  connectorFamily,
  connectorsMate,
  defaultFibers,
  genderFits,
  genderedConnector,
  isMultiFiber,
} from '../optics/connectors';
import { cableSummary, fiberMap } from '../optics/fiber-map';
import type { CableEnd, CableMedia } from '../optics/types';
import { formFactorSpec } from '../ports/form-factors';
import { compatibleCables, expectedCableGender } from '../ports/optic-match';
import { migrateCable } from '../project/migrate';
import { emptyProject, type Project } from '../project/types';
import { CableDrawing } from '../../features/optics/cable-drawing';
import { CableEndFields } from '../../features/optics/cable-end-fields';
import { CableInspector } from '../../features/optics/cable-inspector';

function findFieldElementByLabel(node: ReactNode, label: string): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findFieldElementByLabel(c, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props.label === label && typeof el.props.onChange === 'function') return el;
  const fn = el.type;
  if (typeof fn === 'function') {
    if (typeof el.props.label === 'string' && typeof el.props.onChange === 'function') return undefined;
    const rendered = (fn as (props: Record<string, unknown>) => ReactNode)(el.props);
    return findFieldElementByLabel(rendered, label);
  }
  const children = el.props.children;
  if (children !== undefined && children !== null) {
    return findFieldElementByLabel(children as ReactNode, label);
  }
  return undefined;
}

describe('Optics & Cables fiber mapping, gender clearing on duplex ends, and MTP / MDC connectors', () => {
  it('hides Fiber mapping on non-fiber cables, resets mapping to straight in normalizeCableForType & migrateCable, and never treats DAC as shuffle', () => {
    const fiberShuffle: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mpo8-4x4-copy',
      name: '4x MPO-8F to 4x MPO-8F shuffle copy',
      type: 'fiber-sm',
      fiberCount: 32,
      mapping: 'shuffle',
      polarity: 'B',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'MPO-8', fibers: 8, gender: 'female' },
        b: { count: 4, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const fiberHtml = renderToStaticMarkup(
      <CableInspector cable={fiberShuffle} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(fiberHtml).toContain('Fiber mapping');
    expect(fiberHtml).toContain('Polarity');

    const normalizedDac = normalizeCableForType({
      ...fiberShuffle,
      type: 'copper-dac',
      speedGbps: 800,
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    });
    expect(normalizedDac.mapping).toBe('straight');
    expect(normalizedDac.fiberCount).toBeUndefined();
    expect(normalizedDac.polarity).toBeUndefined();
    expect(isFiberShuffle(normalizedDac)).toBe(false);

    const dacHtml = renderToStaticMarkup(
      <CableInspector cable={normalizedDac} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(dacHtml).toContain('Mapping');
    expect(dacHtml).not.toContain('Fiber mapping');
    expect(dacHtml).not.toContain('Polarity');

    // Even an unnormalized stale DAC payload with mapping='shuffle' must not print 'shuffle' or trace all-to-all:
    const staleDac: CableMedia = { ...normalizedDac, name: '800G 4x OSFP DAC', mapping: 'shuffle' };
    expect(cableSummary(staleDac)).toBe('4x OSFP → 4x OSFP');
    expect(fiberMap(staleDac).links).toEqual([]);
    const drawingHtml = renderToStaticMarkup(<CableDrawing cable={staleDac} />);
    expect(drawingHtml).not.toContain('shuffle');
    expect(drawingHtml).toContain('DAC · 800G · A 4x OSFP → B 4x OSFP');

    const migrated = migrateCable({ ...staleDac } as unknown as Record<string, unknown>);
    expect(migrated.mapping).toBe('straight');

    // Verify `traceTopology` traces 1:1 (4 links total, 1 per port) instead of 4x4=16 all-to-all shuffle:
    const design: RackDesign = {
      ...newDesign('d1', 'Switch Rack', 'network-42ru-600'),
      placements: [
        {
          id: 'sw1',
          deviceId: 'switch-64x800g-osfp',
          label: 'SW1',
          mount: { kind: 'rack', position: 10, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: 'DAC' } },
        },
        {
          id: 'sw2',
          deviceId: 'switch-64x800g-osfp',
          label: 'SW2',
          mount: { kind: 'rack', position: 14, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: 'DAC' } },
        },
      ],
      cables: [
        {
          id: 'run-1',
          mediaId: staleDac.id,
          route: 'left',
          quantity: 1,
          from: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
          to: [1, 2, 3, 4].map((i) => ({ placementId: 'sw2', portRef: `osfp/${i}` })),
        },
      ],
    };
    const layout: DcLayout = {
      ...newLayout('l1', 'Hall'),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'd1', label: 'R1' }],
    };
    const project: Project = { ...emptyProject(), cableMedia: [{ ...staleDac, speedGbps: 3200 }], rackDesigns: [design], layouts: [layout] };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, project);
    const trace = traceTopology(
      lib,
      (id) => (id === 'd1' ? design : undefined),
      layout,
      { assignmentId: 'r1', ports: [{ placementId: 'sw1', portRef: 'osfp/1' }] },
    );
    expect(trace.links).toHaveLength(4);
    const touchingPort1 = trace.links.filter((l) => l.a === 'r1#sw1#osfp/1' || l.b === 'r1#sw1#osfp/1');
    expect(touchingPort1).toHaveLength(1);
    expect(touchingPort1[0]).toMatchObject({
      a: 'r1#sw1#osfp/1',
      b: 'r1#sw2#osfp/1',
    });
  });

  it('clears hidden gender when switching CableEndFields from MPO/MMC to duplex LC and ignores gender on non-multi-fiber connectors', () => {
    let latestEnd: CableEnd = {
      count: 1,
      connector: 'MPO-12',
      fibers: 12,
      gender: 'female',
    };
    const tree = (
      <CableEndFields
        title="A end"
        end={latestEnd}
        fiber={true}
        onChange={(next) => {
          latestEnd = next;
        }}
      />
    );
    const beforeHtml = renderToStaticMarkup(tree);
    expect(beforeHtml).toContain('Gender');

    const connectorField = findFieldElementByLabel(tree, 'Connector');
    expect(connectorField).toBeDefined();
    (connectorField!.props.onChange as (v: string) => void)('LC');

    expect(latestEnd.connector).toBe('LC');
    expect('gender' in latestEnd).toBe(false);
    expect(latestEnd.fibers).toBeUndefined();
    expect(defaultFibers(latestEnd.connector)).toBe(2);

    const afterHtml = renderToStaticMarkup(
      <CableEndFields title="A end" end={latestEnd} fiber={true} onChange={() => {}} />,
    );
    expect(afterHtml).not.toContain('Gender');

    // `normalizeCableForType`, `migrateCable`, and `genderFits` also strip / ignore stale gender on duplex ends:
    const normalizedLc = normalizeCableForType({
      schema: 'dc-lab/cable@1',
      id: 'lc-stale-gender',
      name: 'LC patch',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'LC', gender: 'female' },
        b: { count: 1, connector: 'MDC', gender: 'female' },
      },
    });
    expect('gender' in normalizedLc.ends.a).toBe(false);
    expect('gender' in normalizedLc.ends.b).toBe(false);

    expect(genderFits('female', 'male', 'LC')).toBe(true);
    expect(genderFits('female', 'male', 'MDC')).toBe(true);
    expect(genderFits('female', 'male', 'MPO-12')).toBe(false);
    expect(genderFits('female', 'male', 'MTP-12')).toBe(false);

    const staleLcCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'lc-with-hidden-gender',
      name: 'LC SMF',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'LC', gender: 'female' },
        b: { count: 1, connector: 'LC', gender: 'female' },
      },
    };
    expect(
      endFits(staleLcCable, 'a', {
        connector: 'LC',
        cableGender: 'male',
        portGbps: 400,
        reach: 'FR4',
        mode: '1x400G',
        label: 'LC',
      }),
    ).toBe(true);
  });

  it('recognizes MTP / MTP-8 / MTP-12 / MTP-16 / MTP-24 as multi-fiber MPO mates and MDC / LC duplex / FC / ST as 2F fiber connectors', () => {
    expect(isMultiFiber('MTP')).toBe(true);
    expect(isMultiFiber('MTP-8')).toBe(true);
    expect(isMultiFiber('MTP-12')).toBe(true);
    expect(isMultiFiber('MTP-16')).toBe(true);
    expect(isMultiFiber('MTP-24')).toBe(true);
    expect(isMultiFiber('MDC')).toBe(false);
    expect(isMultiFiber('LC')).toBe(false);

    expect(connectorFamily('MTP')).toBe('MPO-12');
    expect(connectorFamily('MTP-8')).toBe('MPO-12');
    expect(connectorFamily('MTP-12')).toBe('MPO-12');
    expect(connectorFamily('MTP-16')).toBe('MPO-16');
    expect(connectorFamily('MTP-24')).toBe('MPO-24');

    expect(connectorsMate('MTP', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-8', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-12', 'MPO-12')).toBe(true);
    expect(connectorsMate('MTP-12', 'MPO-8')).toBe(true);
    expect(connectorsMate('MTP-16', 'MPO-16')).toBe(true);
    expect(connectorsMate('MTP-24', 'MPO-24')).toBe(true);
    expect(connectorsMate('MTP-16', 'MPO-12')).toBe(false);
    expect(connectorsMate('LC duplex', 'LC')).toBe(true);
    expect(connectorsMate('MDC', 'MDC')).toBe(true);
    expect(connectorsMate('MDC', 'LC')).toBe(false);

    expect(defaultFibers('MTP')).toBe(12);
    expect(defaultFibers('MTP-8')).toBe(8);
    expect(defaultFibers('MTP-12')).toBe(12);
    expect(defaultFibers('MTP-16')).toBe(16);
    expect(defaultFibers('MTP-24')).toBe(24);
    expect(defaultFibers('MDC')).toBe(2);
    expect(defaultFibers('LC duplex')).toBe(2);
    expect(defaultFibers('FC')).toBe(2);
    expect(defaultFibers('ST')).toBe(2);

    expect(genderedConnector('MTP-12', 'female')).toBe('MTP-12F');
    expect(genderedConnector('MTP-16', 'male')).toBe('MTP-16M');
    expect(genderedConnector('MDC', 'female')).toBe('MDC');

    expect(formFactorSpec('MTP-12').kind).toBe('fiber');
    expect(formFactorSpec('MTP-16').kind).toBe('fiber');
    expect(formFactorSpec('MDC').kind).toBe('fiber');

    const mtpCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mtp12-smf',
      name: 'MTP-12F SMF patch',
      type: 'fiber-sm',
      fiberCount: 12,
      mapping: 'straight',
      polarity: 'B',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MTP-12', gender: 'female' },
        b: { count: 1, connector: 'MTP-12', gender: 'female' },
      },
    };
    const mtpInspectorHtml = renderToStaticMarkup(
      <CableInspector cable={mtpCable} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(mtpInspectorHtml).toContain('Gender');
    expect(mtpInspectorHtml).toContain('Polarity');
    expect(mtpInspectorHtml).toContain('12F connected');

    const mdcCable: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mdc-smf',
      name: 'MDC duplex SMF patch',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MDC' },
        b: { count: 1, connector: 'MDC' },
      },
    };
    expect(fiberMap(mdcCable).links).toHaveLength(2);
    const mdcInspectorHtml = renderToStaticMarkup(
      <CableInspector cable={mdcCable} readOnly={false} onChange={() => {}} onDuplicate={() => {}} />,
    );
    expect(mdcInspectorHtml).toContain('2F connected');
    expect(mdcInspectorHtml).not.toContain('Gender');

    // Verify `MTP-12F` cable mates cleanly with `MPO-12` transceiver ports in `compatibleCables`, `applicableCables`, and `cableIssues`:
    const project: Project = { ...emptyProject(), cableMedia: [mtpCable] };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, project);
    const dr8Optic = lib.optics
      .items()
      .find((o) => (o.packaging ?? 'module') === 'module' && /^MPO-12$/i.test(o.fiberConnector) && o.formFactor === 'OSFP' && o.speedGbps === 800)!;
    expect(dr8Optic).toBeDefined();
    const sw = lib.devices.get('switch-64x800g-osfp')!;
    const osfpGroup = sw.ports.find((g) => g.id === 'osfp')!;
    expect(expectedCableGender(osfpGroup, dr8Optic)).toBe('female');
    const compat = compatibleCables(lib, osfpGroup, dr8Optic, dr8Optic.reach, '1x800G');
    expect(compat.some((c) => c.id === mtpCable.id)).toBe(true);

    const design: RackDesign = {
      ...newDesign('d-mtp', 'MTP Test Rack', 'network-42ru-600'),
      placements: [
        {
          id: 'sw1',
          deviceId: 'switch-64x800g-osfp',
          label: 'SW1',
          mount: { kind: 'rack', position: 10, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: dr8Optic.reach, opticId: dr8Optic.id } },
        },
        {
          id: 'sw2',
          deviceId: 'switch-64x800g-osfp',
          label: 'SW2',
          mount: { kind: 'rack', position: 14, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: dr8Optic.reach, opticId: dr8Optic.id } },
        },
      ],
      cables: [
        {
          id: 'mtp-run',
          mediaId: mtpCable.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    };
    const app = applicableCables(
      lib,
      design,
      [{ placementId: 'sw1', portRef: 'osfp/2' }],
      [{ placementId: 'sw2', portRef: 'osfp/2' }],
    );
    expect(app.some((c) => c.id === mtpCable.id)).toBe(true);
    expect(cableIssues(lib, design, design.cables[0]!)).toEqual([]);
  });
});
