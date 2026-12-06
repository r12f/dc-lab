import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CableDrawing, conductorPairs } from '../../features/optics/cable-drawing';
import { library } from '../../test/builders';
import { newCable } from './factory';
import { cableConnectorPairs, cablePairs, fiberMap } from './fiber-map';
import type { CableMedia } from './types';

function build4xMpo12To6xMpo8Trunk(mapping: CableMedia['mapping'] = 'straight'): CableMedia {
  return {
    ...newCable('mpo12-4x-to-mpo8-6x-smf'),
    name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
    type: 'fiber-sm',
    fiberCount: 48,
    mapping,
    polarity: 'B',
    ends: {
      a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
      b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
    },
  };
}

describe('fiberMap and cableConnectorPairs for straight conversion trunks', () => {
  it('matches conductorPairs and cableConnectorPairs for 4x MPO-12F -> 6x MPO-8F, reversed orientation, unused fibers, and partial trunks', () => {
    const trunk = build4xMpo12To6xMpo8Trunk('straight');
    const fm = fiberMap(trunk);
    const opticsPairs = conductorPairs(trunk, fm.pairs)
      .flatMap((row, a) => row.map((fibers, b) => (fibers > 0 ? ([a, b] as [number, number]) : undefined)))
      .filter((x): x is [number, number] => x !== undefined);

    const expectedForward: [number, number][] = [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 3],
      [2, 4],
      [3, 4],
      [3, 5],
    ];
    expect(opticsPairs).toEqual(expectedForward);
    expect(cablePairs(4, 6, false)).toEqual(expectedForward);
    expect(cableConnectorPairs(trunk, 4, 6, 'a')).toEqual(expectedForward);

    const opticsSvg = renderToStaticMarkup(<CableDrawing cable={trunk} />);
    expect(opticsSvg.match(/<path\b/g) ?? []).toHaveLength(16);

    const expectedReverse: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 1],
      [3, 2],
      [4, 2],
      [4, 3],
      [5, 3],
    ];
    expect(cablePairs(6, 4, false)).toEqual(expectedReverse);
    expect(cableConnectorPairs(trunk, 6, 4, 'b')).toEqual(expectedReverse);

    const shuffleTrunk = build4xMpo12To6xMpo8Trunk('shuffle');
    expect(cablePairs(4, 6, true)).toHaveLength(24);
    expect(cableConnectorPairs(shuffleTrunk, 4, 6, 'a')).toHaveLength(24);

    const asymUnusedB: CableMedia = {
      ...trunk,
      id: 'mpo12-3x-to-mpo8-6x-36f',
      fiberCount: 36,
      ends: {
        a: { count: 3, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    expect(fiberMap(asymUnusedB).unusedB).toBe(12);
    expect(cableConnectorPairs(asymUnusedB, 3, 6, 'a')).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 3],
      [2, 4],
    ]);

    const lib = library();
    const mmcTrunk = lib.cableMedia.get('mmc16-mpo8-160f-trunk-smf')!;
    expect(cableConnectorPairs(mmcTrunk, 10, 16, 'a')).toEqual(
      Array.from({ length: 16 }, (_, j) => [Math.floor(j / 2), j]),
    );
  });
});
