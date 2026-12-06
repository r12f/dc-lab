import { describe, expect, it } from 'vitest';
import { SAMPLE_TOPOLOGY } from './sample';
import { pick, sliceTopo, withGaps } from './slice';
import { parseVirtual } from './virtual';

describe('slice', () => {
  it('picks first, second and last, and marks the gaps', () => {
    expect(pick(['1', '2', '3', '4'])).toEqual(['1', '2', '4']);
    expect(pick(['1', '2'])).toEqual(['1', '2']);
    expect(withGaps(['1', '2', '4'], ['1', '2', '3', '4'])).toEqual(['1', '2', null, '4']);
    expect(withGaps(['2', '3'], ['1', '2', '3', '4'])).toEqual([null, '2', '3', null]);
  });

  it('follows a map: first, second, last targets, each with its mapped sources in map order', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const s = sliceTopo(
      v,
      new Map([
        ['server', ['su']],
        ['t0', ['plane', 'su']],
        ['t1', ['plane']],
        ['t2', ['plane']],
      ]),
    );
    expect(s.get('t1')!.get('plane')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('plane')!.values).toEqual(['1', '5', '2', '6', '4', '8']);
    expect(s.get('t0')!.get('plane')!.order).toEqual(['1', '5', '2', '6', '3', '7', '4', '8']);
    expect(s.get('server')!.get('su')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('su')!.values).toEqual(['1', '2', '4']);
  });
});
