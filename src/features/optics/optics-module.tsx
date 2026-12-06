import { useState } from 'react';
import { useLibrary } from '../../state/use-library';
import { useAppStore } from '../../state/store';
import { ModuleLayout } from '../../ui/module-layout';
import { Sidebar, type SidebarItem } from '../../ui/sidebar';
import { CanvasFrame, EmptyCanvas } from '../../ui/canvas-frame';
import { UndoButton } from '../../ui/undo-button';
import { cableTreePlacement, opticTreePlacement } from '../../domain/optics/grouping';
import { withCableSpecs, withOpticSpecs } from '../../domain/items/variants';
import { fromKey, toKey } from './catalog-ref';
import { useOpticsCatalog } from './use-optics-catalog';
import { NewOpticsMenu } from './new-optics-menu';
import { OpticDrawing } from './optic-drawing';
import { CableDrawing } from './cable-drawing';
import { OpticInspector } from './optic-inspector';
import { CableInspector } from './cable-inspector';
import { useItemVariants } from '../items/use-item-variants';
import { fromItemKey, toItemKey } from '../items/item-key';
import { variantChildren } from '../items/variant-children';
import { ItemVariantEditor } from '../items/item-variant-editor';
import { ItemsSection } from '../items/items-section';
import { ItemTabs } from '../items/item-tabs';


export function OpticsModule() {
  const lib = useLibrary();
  const cat = useOpticsCatalog(lib);
  const [menuOpen, setMenuOpen] = useState(false);
  const mark = (src: string) => (src === 'project' ? ' *' : '');

  const variants = useItemVariants(lib);
  // Type (optic family / cable type) -> item type -> items.
  const items: SidebarItem[] = [
    ...lib.optics.all().map(({ item, source }) => {
      const place = opticTreePlacement(item);
      return {
        id: toKey({ catalog: 'optic', id: item.id }), name: item.name, ...place,
        keywords: `${item.reach} ${item.packaging} ${item.fiberConnector}`,
        badge: `${item.formFactor}${item.packaging === 'pigtail' ? ' pigtail' : ''}${mark(source)}`,
        children: variantChildren(lib, item.id, place.path),
      };
    }),
    ...lib.cableMedia.all().map(({ item, source }) => {
      const place = cableTreePlacement(item);
      const path = place.path;
      return {
        id: toKey({ catalog: 'cable', id: item.id }), name: item.name, ...place,
        keywords: `${item.ends.a.connector} ${item.ends.b.connector} ${item.type} ${item.mapping}`,
        // The name already says the ends; only the project marker is shown.
        badge: mark(source).trim() || undefined,
        children: variantChildren(lib, item.id, path),
      };
    }),
  ];
  // Selection is an item type key or an item key; an item shows its item type below the item editor.
  const selKey = useAppStore((s) => s.selected.optics);
  const rawVariant = lib.variants.get(fromItemKey(selKey));
  const variant = rawVariant && (rawVariant.target === 'optic' || rawVariant.target === 'cable') ? rawVariant : undefined;
  const ref = variant ? { catalog: variant.target === 'cable' ? 'cable' as const : 'optic' as const, id: variant.itemId } : cat.ref;
  const optic = ref?.catalog === 'optic' ? lib.optics.get(ref.id) : undefined;
  const cable = ref?.catalog === 'cable' ? lib.cableMedia.get(ref.id) : undefined;
  const drawingOptic = optic && withOpticSpecs(optic, variant?.target === 'optic' ? variant : undefined);
  const drawingCable = cable && withCableSpecs(cable, variant?.target === 'cable' ? variant : undefined);
  const typeReadOnly = !!ref && (ref.catalog === 'optic' ? lib.optics : lib.cableMedia).sourceOf(ref.id) === 'builtin';
  const selectKey = useAppStore((s) => s.select);
  const chooseItem = (id: string) => selectKey('optics', toItemKey(id));
  const withRef = (key: string, f: (r: NonNullable<typeof ref>) => void) => { const r = fromKey(key); if (r) f(r); };
  const header = ref && (variant
    ? <>
        <button type="button" className="link" onClick={() => cat.choose(ref)}>← All items</button>
        <ItemVariantEditor lib={lib} variant={variant} itemTypeName={(optic ?? cable)?.name ?? ''} commands={variants}
          onDeleted={() => cat.choose(ref)}
          readOnly={variants.isReadOnly(variant, typeReadOnly)} />
      </>
    : <ItemsSection lib={lib} target={ref.catalog} itemId={ref.id} commands={variants} onSelect={chooseItem} />);

  return (
    <ModuleLayout
      sidebar={
        <Sidebar title="Optics & Cables" items={items} filterable defaultCollapsed selectedId={selKey}
          onSelect={(k) => (fromItemKey(k) ? selectKey('optics', k) : cat.choose(fromKey(k)))}
          onNew={() => setMenuOpen((o) => !o)}
          onDuplicate={(k) => {
            if (variant) {
              if (!variants.canDuplicate(variant)) return;
              chooseItem(variants.duplicate(variant));
            } else withRef(k, cat.duplicate);
          }}
          canDuplicate={() => (variant ? variants.canDuplicate(variant) : true)}
          onDelete={(k) => { if (variant) { variants.del(variant); cat.choose(ref); } else withRef(k, cat.del); }}
          canDelete={(k) => {
            if (variant) return variants.canDelete(variant);
            const r = fromKey(k);
            return !!r && cat.collection(r.catalog).sourceOf(r.id) === 'project';
          }}
          header={menuOpen && <NewOpticsMenu onClose={() => setMenuOpen(false)} onPick={(c) => cat.create(c.catalog, c.baseId, c.build)} />}
        />
      }
      canvas={
        drawingOptic && optic ? (
          <CanvasFrame title={optic.name} exportName={optic.id} toolbar={<UndoButton />}>{(r) => <OpticDrawing ref={r} optic={drawingOptic} />}</CanvasFrame>
        ) : drawingCable && cable ? (
          <CanvasFrame title={cable.name} exportName={cable.id} toolbar={<UndoButton />}>{(r) => <CableDrawing ref={r} cable={drawingCable} />}</CanvasFrame>
        ) : <EmptyCanvas text="Select or create an optic or cable." />
      }
      inspector={
        ref && (optic || cable) ? (
          <ItemTabs key={`${ref.catalog}:${ref.id}`} items={header} itemCount={lib.variants.of(ref.id).length}
            itemSelected={!!variant}
            selectedItemId={variant?.id}
            selectedItemBuiltin={!!variant && typeReadOnly && lib.variants.isSynthesized(variant.id)}
            ownerSection={ref.catalog === 'cable' ? 'cables' : 'optics'}
            onLeaveItem={() => variant && cat.choose(ref)}>
            {optic ? (
              <OpticInspector optic={optic} readOnly={typeReadOnly} onChange={(o) => cat.save('optic', o)}
                onDuplicate={() => cat.duplicate({ catalog: 'optic', id: optic.id })} />
            ) : cable && (
              <CableInspector cable={cable} readOnly={typeReadOnly} onChange={(c) => cat.save('cable', c)}
                onDuplicate={() => cat.duplicate({ catalog: 'cable', id: cable.id })} />
            )}
          </ItemTabs>
        ) : undefined
      }
    />
  );
}
