import { describe, expect, it } from 'vitest';
import { uniqueId, uniqueIdAllocator, uniqueName, uniqueNameAllocator } from './ids';

describe('amortized ID and name allocators', () => {
  it('matches stateless uniqueId and uniqueName across interleaved, dense, and sparse inputs', () => {
    const initialIds = Array.from({ length: 250 }, (_, idx) => `r-${idx + 1}`);
    initialIds.push('row', 'row-3', 'pdu-2');
    const oracleIdSet = new Set(initialIds);
    const allocId = uniqueIdAllocator(initialIds);
    const idBases = [
      'r',
      'r',
      'r-251',
      'r',
      'row',
      'row',
      'row',
      'aisle',
      'aisle',
      'pdu',
      'pdu',
      'pdu',
      ...Array.from({ length: 40 }, () => 'r'),
    ];
    for (const base of idBases) {
      const expected = uniqueId(base, oracleIdSet);
      oracleIdSet.add(expected);
      expect(allocId(base)).toBe(expected);
    }

    const initialNames = ['  Sidepod L  ', 'Sidepod L 3', 'Hall A'];
    const oracleNameSet = new Set(initialNames.map((s) => s.trim()));
    const allocName = uniqueNameAllocator(initialNames);
    for (const base of ['Sidepod L', '  Sidepod L ', 'Sidepod L', 'Hall A', 'Hall A', 'Rack 1']) {
      const expected = uniqueName(base, oracleNameSet);
      oracleNameSet.add(expected);
      expect(allocName(base)).toBe(expected);
    }
  });
});
