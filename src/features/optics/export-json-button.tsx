import { effectiveCatalogProperties } from '../../domain/items/variants';
import { serializeCatalogItem } from '../../domain/project/serializer';
import type { PropertyValue } from '../../domain/properties/types';
import { downloadText } from '../../io/download';
import { useAppStore } from '../../state/store';
import { useLibrary } from '../../state/use-library';
import { Button } from '../../ui/button';

/** Downloads one catalog item as a standalone JSON file (one file per item, like the built-in catalog, including effective custom properties). */
export function ExportJsonButton({
  schema,
  item,
  label,
}: {
  schema: string;
  item: { id: string; properties?: Record<string, PropertyValue> };
  label: string;
}) {
  const lib = useLibrary();
  return (
    <Button
      onClick={() => {
        const effProps = effectiveCatalogProperties(lib.variants, item.id, item.properties);
        downloadText(`${item.id}.json`, serializeCatalogItem(schema, item, effProps, useAppStore.getState().project.propertyDefs));
      }}
    >
      {label}
    </Button>
  );
}
