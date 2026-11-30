/** Lowercase kebab-case id from free text. */
export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
}

/** `base`, or `base-2`, `base-3`... — the first not in `taken`. */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const set = new Set(taken);
  if (!set.has(base)) return base;
  let i = 2;
  while (set.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/** `base`, or `base 2`, `base 3`... — the first human-readable name not in `taken`. */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const set = new Set(Array.from(taken, (s) => s.trim()));
  const clean = base.trim();
  if (!set.has(clean)) return clean;
  let i = 2;
  while (set.has(`${clean} ${i}`)) i++;
  return `${clean} ${i}`;
}
