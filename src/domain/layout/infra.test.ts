import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newLayout, withColo } from './factory';
import { infraGroups, infraWarnings, servedRacks } from './infra';
import type { DcLayout, RackAssignment, Row } from './types';

describe('infrastructure sidecar racks (power and CDU)', () => {
  const itFrame = rackFrame({ id: 'rack-it', kind: 'server', units: 48 });
  const powerFrame = rackFrame({ id: 'rack-pwr', kind: 'power', units: 48 });
  const cduFrame = rackFrame({ id: 'rack-cdu', kind: 'cdu', units: 48, emptyWeightKg: 0 });

  const load30kw = device({
    id: 'load-30kw',
    category: 'server',
    height: { units: 2 },
    power: { typicalW: 25000, maxW: 30000 },
    psus: undefined,
    ports: [],
  });
  const powerShelf = device({
    id: 'ps-110kw',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 109800 },
  });
  const sidecarCdu = device({
    id: 'cdu-110kw',
    category: 'cdu',
    height: { units: 48 },
    power: { typicalW: 0, maxW: 0 },
    cooling: { capacityKw: 110, pumpW: 0 },
  });
  const lib = library({
    devices: [load30kw, powerShelf, sidecarCdu],
    racks: [itFrame, powerFrame, cduFrame],
  });

  const rackAt = (position: number) => ({ kind: 'rack' as const, position, face: 'front' as const });
  const it30 = rackDesign({
    id: 'it',
    name: 'IT',
    templateId: itFrame.id,
    placements: [newPlacement('l', load30kw.id, 'L1', rackAt(1))],
  });
  const pwr = rackDesign({
    id: 'pw',
    name: 'Power',
    templateId: powerFrame.id,
    placements: [newPlacement('s', powerShelf.id, 'PS1', rackAt(1))],
  });
  const cdu = rackDesign({
    id: 'cd',
    name: 'CDU',
    templateId: cduFrame.id,
    placements: [newPlacement('c', sidecarCdu.id, 'CDU1', rackAt(1))],
  });
  const all: RackDesign[] = [it30, pwr, cdu];
  const designs = (id: string) => all.find((d) => d.id === id);

  const row: Row = {
    id: 'r1',
    name: 'Row 1',
    tileCount: 12,
    tileWidthMm: 600,
    tileDepthMm: 1200,
    powerBudgetKw: 1000,
    frontFacing: 'east',
  };
  const at = (id: string, designId: string, startTile: number, extra: Partial<RackAssignment> = {}): RackAssignment => ({
    id,
    rowId: 'r1',
    startTile,
    designId,
    label: id,
    ...extra,
  });
  const layoutWith = (assignments: RackAssignment[]): DcLayout => ({
    ...withColo(newLayout('l', 'L'), { rows: [row], sequence: ['r1'] }),
    assignments,
  });

  it('computes supply capacity on power racks and full-height cooling capacity on CDU racks', () => {
    const p = computeRackMetrics(lib, pwr);
    expect(p.supplyCapacityW).toBe(109800);
    expect(p.warnings).toEqual([]);

    const c = computeRackMetrics(lib, cdu);
    expect(c.coolingCapacityKw).toBe(110);
    expect(c.usedUnits).toBe(48);
    expect(c.totalUnits).toBe(48);
    expect(c.warnings).toEqual([]);
  });

  it('serves adjacent IT racks across other-role sidecars until a gap or same-role sidecar', () => {
    const layout = layoutWith([
      at('a', 'it', 0),
      at('b', 'it', 1),
      at('P', 'pw', 2),
      at('c', 'it', 3),
      at('C', 'cd', 4),
      at('d', 'it', 5),
      at('e', 'it', 7),
    ]);
    const ids = (x: RackAssignment[]) => x.map((a) => a.id).sort();
    expect(ids(servedRacks(lib, designs, layout, layout.assignments[2]!))).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(servedRacks(lib, designs, layout, layout.assignments[4]!))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('checks supply and cooling capacity against max power of served IT racks', () => {
    const overloaded = layoutWith([
      at('a', 'it', 0),
      at('b', 'it', 1),
      at('P', 'pw', 2),
      at('C', 'cd', 3),
      at('c', 'it', 4),
      at('d', 'it', 5),
    ]);
    const [group] = infraGroups(lib, designs, overloaded, 'power');
    expect(group).toMatchObject({ capacityKw: 109.8, loadKw: 120, ok: false });
    expect(infraWarnings(lib, designs, overloaded).join('\n')).toMatch(
      /P: supply 109\.80 kW < 120\.00 kW max of a, b, c, d/,
    );
    expect(infraWarnings(lib, designs, overloaded).join('\n')).toMatch(/C: cooling 110\.00 kW < 120\.00 kW/);

    const ok = layoutWith([
      at('a', 'it', 0),
      at('P', 'pw', 1),
      at('C', 'cd', 2),
      at('c', 'it', 3),
      at('d', 'it', 4),
    ]);
    expect(infraWarnings(lib, designs, ok)).toEqual([]);
  });

  it('pools sidecars serving a common IT rack and honors explicit serves overrides', () => {
    const apart = layoutWith([at('P1', 'pw', 0), at('a', 'it', 1), at('b', 'it', 3), at('P2', 'pw', 4)]);
    expect(infraGroups(lib, designs, apart, 'power').map((g) => g.itIds)).toEqual([['a'], ['b']]);

    const around = layoutWith([at('P1', 'pw', 0), at('a', 'it', 1), at('b', 'it', 2), at('P2', 'pw', 3)]);
    expect(infraGroups(lib, designs, around, 'power')).toHaveLength(1);

    const shared = layoutWith([
      at('P1', 'pw', 0, { serves: ['a', 'b'] }),
      at('a', 'it', 1),
      at('b', 'it', 2),
      at('P2', 'pw', 3, { serves: ['b'] }),
    ]);
    const [group] = infraGroups(lib, designs, shared, 'power');
    expect(group).toMatchObject({ infraIds: ['P1', 'P2'], itIds: ['a', 'b'], capacityKw: 219.6, loadKw: 60, ok: true });
  });

  it('flags an infrastructure sidecar that serves no IT rack', () => {
    expect(infraWarnings(lib, designs, layoutWith([at('C', 'cd', 0)]))).toEqual(['C: serves no IT rack']);
  });
});
