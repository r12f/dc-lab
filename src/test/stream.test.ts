import { describe, expect, it } from 'vitest';
import { decodeStream } from './stream';

describe('decodeStream', () => {
  it('decodes multi-byte UTF-8 characters split across chunk boundaries for both wrapped and raw chunks', () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('row,label\n1,A→B · 日本語\n');
    const splitChunks = [
      { chunk: bytes.slice(0, 13) },
      { chunk: bytes.slice(13, 19) },
      { chunk: bytes.slice(19) },
    ];
    expect(decodeStream(splitChunks)).toBe('row,label\n1,A→B · 日本語\n');
    expect(decodeStream(splitChunks.map((c) => c.chunk))).toBe('row,label\n1,A→B · 日本語\n');
    expect(decodeStream([])).toBe('');
  });
});
