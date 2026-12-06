import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';
import { Library } from '../library/library';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import {
  coerce,
  formatValue,
  newPropertyDef,
  normalizePropertyDef,
  parseChoices,
  valueOf,
} from '../properties/properties';
import type { PropertyDef } from '../properties/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { PropertyDefEditor } from '../../features/properties/property-def-editor';
import { PropertyValueField } from '../../features/properties/property-value-field';

describe('Custom properties choices/defaults editing and orphaned value cleanup', () => {
  it('parses comma-separated choices, validates boolean/number/select coercion, normalizes defs, and guards valueOf/formatValue against wrong-type values', () => {
    expect(parseChoices('Tier 1, Tier 2, Tier 1, ')).toEqual(['Tier 1', 'Tier 2']);

    const boolDef: PropertyDef = { id: 'approved', name: 'Approved', appliesTo: ['device'], type: 'boolean', showInBom: true };
    expect(coerce(boolDef, 'true')).toBe(true);
    expect(coerce(boolDef, 'false')).toBe(false);
    expect(coerce(boolDef, '')).toBeUndefined();
    expect(coerce(boolDef, 't')).toBeUndefined();

    const numDef: PropertyDef = { id: 'lead', name: 'Lead', appliesTo: ['device'], type: 'number', unit: 'days', showInBom: true };
    expect(coerce(numDef, '1.5')).toBe(1.5);
    expect(coerce(numDef, '-2.5')).toBe(-2.5);
    expect(valueOf({ properties: { lead: 'StaleText' } }, numDef)).toBeUndefined();
    expect(formatValue(numDef, valueOf({ properties: { lead: 'StaleText' } }, numDef))).toBe('');

    const selectDef: PropertyDef = {
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1', 'Tier 2'],
      defaultValue: 'NotAChoice',
      unit: 'days',
      showInBom: true,
    };
    expect(coerce(selectDef, 'Tier 2')).toBe('Tier 2');
    expect(coerce(selectDef, 'Unknown')).toBeUndefined();

    const normalized = normalizePropertyDef(selectDef);
    expect(normalized.defaultValue).toBeUndefined();
    expect(normalized.unit).toBeUndefined();
  });

  it('renders selector Defaults for boolean and select PropertyDefEditor and decimal inputs for number properties', () => {
    const boolHtml = renderToStaticMarkup(
      <PropertyDefEditor
        def={{ id: 'b', name: 'Approved', appliesTo: ['device'], type: 'boolean', defaultValue: true, showInBom: false }}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(boolHtml).toMatch(/Default<\/span><select><option value="">—<\/option><option value="true" selected="">Yes<\/option><option value="false">No<\/option><\/select>/);

    const selectHtml = renderToStaticMarkup(
      <PropertyDefEditor
        def={{ id: 's', name: 'Tier', appliesTo: ['device'], type: 'select', options: ['Tier 1', 'Tier 2'], defaultValue: 'Tier 2', showInBom: false }}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(selectHtml).toContain('<option value="Tier 1">Tier 1</option>');
    expect(selectHtml).toContain('<option value="Tier 2" selected="">Tier 2</option>');

    const numDef: PropertyDef = { id: 'n', name: 'Offset', appliesTo: ['device'], type: 'number', defaultValue: 1.5, showInBom: false };
    const numDefHtml = renderToStaticMarkup(<PropertyDefEditor def={numDef} onChange={() => {}} onRemove={() => {}} />);
    const numValHtml = renderToStaticMarkup(<PropertyValueField def={numDef} value={-2.5} onChange={() => {}} />);
    expect(numDefHtml).toContain('inputMode="decimal"');
    expect(numDefHtml).toContain('value="1.5"');
    expect(numValHtml).toContain('inputMode="decimal"');
    expect(numValHtml).toContain('value="-2.5"');
  });

  it('purges stored values across variants, racks, and builtinProperties on removePropertyDef and prunes incompatible values on Type / Choices changes', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    store.getState().setProject(emptyProjectWithTestDevices());

    // Create custom switch, custom rack, and vendor item
    const customRack = { ...structuredClone(SHIPPED_CATALOG.racks[0]), id: 'custom-rack', name: 'Custom Rack', properties: { 'property-1': 'StaleRackText' } };
    store.getState().upsert('racks', customRack);
    store.getState().upsert('variants', {
      id: 'sw-acme',
      name: 'Acme SKU-SW-1',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Acme',
      model: 'SKU-SW-1',
      properties: { 'property-1': 'StaleText' },
    });
    store.getState().setBuiltinProperty('network-42ru-600', 'property-1', 'StaleBuiltin');

    const prop1Text = newPropertyDef('property-1', 'Property 1', ['device', 'rack']);
    store.getState().upsertPropertyDef(prop1Text);

    // Delete property -> removes stored values from variants, racks, and builtinProperties
    store.getState().removePropertyDef('property-1');
    expect(store.getState().project.variants[0].properties).toEqual({});
    expect(store.getState().project.racks[0].properties).toBeUndefined();
    expect(store.getState().project.builtinProperties).toEqual({});

    // Recreating Property 1 as Number (unit = days, showInBom = true) never resurrects StaleText in Rack BOM CSV
    store.getState().upsertPropertyDef({
      id: 'property-1',
      name: 'Property 1',
      appliesTo: ['device', 'rack'],
      type: 'number',
      unit: 'days',
      showInBom: true,
    });

    const p = store.getState().project;
    const lib = new Library(SHIPPED_CATALOG, p, p.hiddenBuiltins, p.builtinProperties, p.builtinProfiles);
    const design = newDesign('d1', 'New rack design', 'network-42ru-600');
    design.placements.push(newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' }));
    design.bomItems = { 'switch-64x800g-osfp': 'sw-acme' };

    const csv = bomTreeToCsv(buildRackBomTree(lib, design)!, p.propertyDefs);
    expect(csv).not.toContain('StaleText');
    expect(csv).toContain('2,64x800G OSFP Switch (2PSU),Switch,Acme SKU-SW-1,,1,,1600,1600,SW1');

    // Also test changing Type and removing a Choice on an active property
    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1', 'Tier 2'],
      showInBom: true,
    });
    store.getState().upsert('variants', {
      ...store.getState().project.variants[0],
      properties: { tier: 'Tier 2' },
    });
    store.getState().upsert('variants', {
      id: 'sw-acme-2',
      name: 'Acme SKU-SW-2',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Acme',
      model: 'SKU-SW-2',
      properties: { tier: 'Tier 1' },
    });

    // Removing 'Tier 2' from options clears sw-acme's 'Tier 2' while keeping sw-acme-2's 'Tier 1'
    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1'],
      showInBom: true,
    });
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme')!.properties).toEqual({});
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme-2')!.properties).toEqual({ tier: 'Tier 1' });

    // Switching 'tier' Type from 'select' -> 'number' clears remaining string value 'Tier 1'
    store.getState().upsertPropertyDef({
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'number',
      showInBom: true,
    });
    expect(store.getState().project.variants.find((v) => v.id === 'sw-acme-2')!.properties).toEqual({});
  });
});
