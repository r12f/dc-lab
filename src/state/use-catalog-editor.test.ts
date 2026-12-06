import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../catalog';
import { library } from '../test/builders';
import { createProjectSlice, type ProjectSlice } from './project-slice';
import { createUiSlice, type UiSlice } from './ui-slice';
import { buildDuplicatedCatalogItemVariants, prepareCatalogItemDuplicate } from './use-catalog-editor';

describe('catalog duplicate helpers', () => {
  it('isolates cross-catalog shared IDs and strips passive cable power overrides inside commitCatalogDuplicate', () => {
    const store = create<ProjectSlice & UiSlice>()((...a) => ({
      ...createProjectSlice(...a),
      ...createUiSlice(...a),
    }));

    const baseOptic = { ...structuredClone(BUILTIN_CATALOG.optics[0]!), id: 'shared-slug', name: 'Shared Optic' };
    const passiveCable = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia.find((c) => c.type === 'copper-dac') ?? BUILTIN_CATALOG.cableMedia[0]!),
      id: 'shared-slug',
      name: 'Shared Passive Cable',
      type: 'copper-dac' as const,
    };

    store.getState().upsert('optics', baseOptic);
    store.getState().upsert('cableMedia', passiveCable);
    store.getState().upsert('variants', {
      id: 'optic-sku-1',
      name: 'VendorA OP-1',
      target: 'optic',
      itemId: 'shared-slug',
      vendor: 'VendorA',
      model: 'OP-1',
      specs: { typicalW: 12 },
      properties: {},
    });
    store.getState().upsert('variants', {
      id: 'cable-sku-1',
      name: 'VendorB CB-1',
      target: 'cable',
      itemId: 'shared-slug',
      vendor: 'VendorB',
      model: 'CB-1',
      specs: { typicalW: 5 },
      properties: {},
    });

    const opticCloneVariants = buildDuplicatedCatalogItemVariants(
      store.getState().project,
      'optic',
      { id: 'shared-slug', name: 'Shared Optic' },
      { id: 'shared-slug-copy', name: 'Shared Optic (copy)' },
    );
    expect(opticCloneVariants).toHaveLength(1);
    expect(opticCloneVariants[0]!.vendor).toBe('VendorA');
    expect(opticCloneVariants[0]!.target).toBe('optic');

    const lib = library(store.getState().project);
    const preparedCable = prepareCatalogItemDuplicate(
      store.getState().project,
      'cableMedia',
      lib.cableMedia,
      'shared-slug',
    )!;
    const pastBefore = store.getState().past.length;
    store.getState().commitCatalogDuplicate('cableMedia', preparedCable.copy, preparedCable.variants, {
      tab: 'optics',
      id: `cable:${preparedCable.copy.id}`,
    });

    expect(store.getState().past.length).toBe(pastBefore + 1);
    const clonedCableVariants = store
      .getState()
      .project.variants.filter((v) => v.target === 'cable' && v.itemId === preparedCable.copy.id);
    expect(clonedCableVariants).toHaveLength(1);
    expect(clonedCableVariants[0]!.vendor).toBe('VendorB');
    expect(clonedCableVariants[0]!.specs).toBeUndefined();

    store.getState().undo();
    expect(store.getState().project.cableMedia.some((c) => c.id === preparedCable.copy.id)).toBe(false);
    expect(store.getState().project.variants.some((v) => v.itemId === preparedCable.copy.id)).toBe(false);
    expect(store.getState().selected.optics).toBeUndefined();
  });
});
