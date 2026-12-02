/** Lowercase kebab-case id from free text. */
export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
}

/** `base`, or `base-2`, `base-3`... — the first not in `taken`. */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const set: ReadonlySet<string> = taken instanceof Set ? taken : new Set(taken);
  if (!set.has(base)) return base;
  let i = 2;
  while (set.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/**
 * Stateful allocator returning `base`, `base-2`, `base-3`... in amortized `O(1)` time per call,
 * producing the exact same ID sequence as repeated `uniqueId(base, taken)` + `taken.add(id)` calls.
 */
export function uniqueIdAllocator(taken: Iterable<string> = []): (base: string) => string {
  const used = new Set(taken);
  const nextSuffix = new Map<string, number>();
  return (base: string): string => {
    if (!used.has(base)) {
      used.add(base);
      if (!nextSuffix.has(base)) nextSuffix.set(base, 2);
      return base;
    }
    let i = nextSuffix.get(base) ?? 2;
    while (used.has(`${base}-${i}`)) i++;
    const id = `${base}-${i}`;
    used.add(id);
    nextSuffix.set(base, i + 1);
    return id;
  };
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

/**
 * Stateful allocator returning `base`, `base 2`, `base 3`... in amortized `O(1)` time per call,
 * producing the exact same name sequence as repeated `uniqueName(base, taken)` + `taken.add(name)` calls.
 */
export function uniqueNameAllocator(taken: Iterable<string> = []): (base: string) => string {
  const used = new Set<string>();
  for (const s of taken) used.add(s.trim());
  const nextSuffix = new Map<string, number>();
  return (base: string): string => {
    const clean = base.trim();
    if (!used.has(clean)) {
      used.add(clean);
      if (!nextSuffix.has(clean)) nextSuffix.set(clean, 2);
      return clean;
    }
    let i = nextSuffix.get(clean) ?? 2;
    while (used.has(`${clean} ${i}`)) i++;
    const name = `${clean} ${i}`;
    used.add(name);
    nextSuffix.set(clean, i + 1);
    return name;
  };
}
