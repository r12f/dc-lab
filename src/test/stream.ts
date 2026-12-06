export function decodeStream(chunks: Iterable<{ chunk: Uint8Array } | Uint8Array>): string {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const item of chunks) {
    const bytes = item instanceof Uint8Array ? item : item.chunk;
    parts.push(decoder.decode(bytes, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts.join('');
}
