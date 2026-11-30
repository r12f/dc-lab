import { effectiveCatalogProperties } from '../../domain/items/variants';
import type { PropertyValue } from '../../domain/properties/types';
import { downloadText } from '../../io/download';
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
        const { properties: ownProps, ...rest } = item;
        const effProps = effectiveCatalogProperties(lib.variants, item.id, ownProps);
        downloadText(
          `${item.id}.json`,
          JSON.stringify({ schema, ...rest, ...(effProps ? { properties: effProps } : {}) }, null, 2),
        );
      }}
    >
      {label}
    </Button>
  );
}
