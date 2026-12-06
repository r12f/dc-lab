import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '../../domain/properties/types';
import { PropertyDefEditor } from './property-def-editor';

describe('PropertyDefEditor', () => {
  it('renders selector defaults for boolean and select definitions and decimal input for number definitions', () => {
    const boolHtml = renderToStaticMarkup(
      <PropertyDefEditor
        def={{ id: 'b', name: 'Approved', appliesTo: ['device'], type: 'boolean', defaultValue: true, showInBom: false }}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(boolHtml).toMatch(
      /Default<\/span><select><option value="">—<\/option><option value="true" selected="">Yes<\/option><option value="false">No<\/option><\/select>/,
    );

    const selectHtml = renderToStaticMarkup(
      <PropertyDefEditor
        def={{
          id: 's',
          name: 'Tier',
          appliesTo: ['device'],
          type: 'select',
          options: ['Tier 1', 'Tier 2'],
          defaultValue: 'Tier 2',
          showInBom: false,
        }}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(selectHtml).toContain('<option value="Tier 1">Tier 1</option>');
    expect(selectHtml).toContain('<option value="Tier 2" selected="">Tier 2</option>');

    const numDef: PropertyDef = {
      id: 'n',
      name: 'Offset',
      appliesTo: ['device'],
      type: 'number',
      defaultValue: 1.5,
      showInBom: false,
    };
    const numDefHtml = renderToStaticMarkup(<PropertyDefEditor def={numDef} onChange={() => {}} onRemove={() => {}} />);
    expect(numDefHtml).toContain('inputMode="decimal"');
    expect(numDefHtml).toContain('value="1.5"');
  });
});
