import { genericVariantId } from '../../domain/items/types';
import { effectiveCatalogProperties } from '../../domain/items/variants';
import type { Library } from '../../domain/library/library';
import { serializeRack } from '../../domain/project/serializer';
import { defaultSideElements, footprintTiles, overallWidthMm } from '../../domain/rack/side-elements';
import type { RackKind, RackTemplate } from '../../domain/rack/types';
import { normalizeRack, RACK_KINDS } from '../../domain/rack/types';
import type { UnitSystem } from '../../domain/units';
import { downloadText } from '../../io/download';
import { useAppStore } from '../../state/store';
import { Button } from '../../ui/button';
import { NumberField, Section, SelectField, TextField } from '../../ui/fields';
import { ItemSource } from '../../ui/item-source';
import { ReadOnlyNotice } from '../../ui/read-only-notice';
import type { ItemVariantCommands } from '../items/use-item-variants';
import { CustomPropertiesSection } from '../properties/custom-properties-section';
import { SideElementsEditor } from './side-elements-editor';

interface Props {
  lib: Library;
  variants: ItemVariantCommands;
  rack: RackTemplate;
  readOnly: boolean;
  onChange(rack: RackTemplate): void;
  onDuplicate(): void;
  selectedElementId?: string;
  onSelectElement(id: string | undefined): void;
}

const kindOptions = (Object.keys(RACK_KINDS) as RackKind[]).map((k) => ({ value: k, label: RACK_KINDS[k] }));
const systemOptions: { value: UnitSystem; label: string }[] = [{ value: 'RU', label: 'RU' }, { value: 'OU', label: 'OU' }];

const sideSignature = (els: { side: string; faces: string; inside?: boolean; widthMm: number }[]) => els.map((e) => `${e.side}:${e.faces}:${!!e.inside}:${e.widthMm}`).join();

/** Changing kind swaps in that kind's default side elements, unless the user customised them. */
function withKind(r: RackTemplate, kind: RackKind): Partial<RackTemplate> {
  const untouched = sideSignature(r.sideElements) === sideSignature(defaultSideElements(r.kind, r));
  return untouched ? { kind, sideElements: defaultSideElements(kind, r) } : { kind };
}

export function RackInspector({ lib, variants, rack: r, readOnly, onChange, onDuplicate, selectedElementId, onSelectElement }: Props) {
  const set = (patch: Partial<RackTemplate>) => onChange(normalizeRack({ ...r, ...patch }));
  const gid = genericVariantId(r.id);
  const genericItem = lib.variants.get(gid) ?? {
    id: gid,
    name: r.name,
    target: 'rack' as const,
    itemId: r.id,
    vendor: 'Generic',
    model: r.name,
    properties: r.properties,
  };
  const genericBuiltin = readOnly && lib.variants.isSynthesized(gid);
  const exportProperties = effectiveCatalogProperties(lib.variants, r.id, r.properties);

  return (
    <>
      <ItemSource section="rack_frames" itemId={r.id} builtin={readOnly} />
      {readOnly && <ReadOnlyNotice onDuplicate={onDuplicate} />}
      <fieldset disabled={readOnly} className="plain">
        <Section title="General">
          <TextField label="Id" value={r.id} onChange={() => undefined} disabled />
          <TextField label="Name" value={r.name} onChange={(name) => set({ name })} />
          <SelectField<RackKind> label="Kind" value={r.kind} options={kindOptions} onChange={(kind) => set(withKind(r, kind))} />
          <div className="row2">
            <NumberField label="Units" value={r.units} min={1} commitOnBlur onChange={(units) => set({ units })} />
            <SelectField<UnitSystem> label="Unit" value={r.unitSystem} options={systemOptions} onChange={(unitSystem) => set({ unitSystem })} />
          </div>
        </Section>
        <Section title="Dimensions">
          <div className="row3">
            <NumberField label="Width mm" value={r.widthMm} min={1} onChange={(widthMm) => set({ widthMm })} />
            <NumberField label="Depth mm" value={r.depthMm} min={1} onChange={(depthMm) => set({ depthMm })} />
            <NumberField label="Height mm" value={r.heightMm} min={1} onChange={(heightMm) => set({ heightMm })} />
          </div>
          <p className="muted">{`Footprint ${footprintTiles(r).wide} x ${footprintTiles(r).deep} tiles — computed: ${overallWidthMm(r.widthMm, r.sideElements)} mm wide (body + side elements outside it) x ${r.depthMm} mm deep, over 600 mm tiles.`}</p>
        </Section>
        <Section title="Limits">
          <div className="row3">
            <NumberField label="Empty kg" value={r.emptyWeightKg} min={0} onChange={(emptyWeightKg) => set({ emptyWeightKg })} />
            <NumberField label="Max load kg" value={r.maxLoadKg} min={0} onChange={(maxLoadKg) => set({ maxLoadKg })} />
            <NumberField label="Max power W" value={r.maxPowerW} min={0} onChange={(maxPowerW) => set({ maxPowerW })} />
          </div>
          <TextField label="Notes" value={r.notes ?? ''} onChange={(notes) => set({ notes })} />
        </Section>
        <SideElementsEditor rack={r} onChange={onChange} selectedId={selectedElementId} onSelect={onSelectElement} />
      </fieldset>
      <CustomPropertiesSection
        target="rack"
        item={genericItem}
        builtin={genericBuiltin}
        onChange={(properties) => {
          if (!readOnly && r.properties !== undefined) {
            const { properties: _p, ...cleanRack } = r;
            void _p;
            onChange(cleanRack);
          }
          variants.save({ ...genericItem, properties });
        }}
      />
      <Button
        onClick={() => {
          const { propertyDefs } = useAppStore.getState().project;
          downloadText(`${r.id}.json`, serializeRack(r, exportProperties, propertyDefs, lib.variants.of(r.id)));
        }}
      >
        Export rack JSON
      </Button>
    </>
  );
}
