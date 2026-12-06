import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '../../domain/properties/types';
import { PropertyValueField } from './property-value-field';

describe('PropertyValueField', () => {
  it('renders decimal input mode and signed numeric values for number properties', () => {
    const numDef: PropertyDef = {
      id: 'n',
      name: 'Offset',
      appliesTo: ['device'],
      type: 'number',
      defaultValue: 1.5,
      showInBom: false,
    };
    const html = renderToStaticMarkup(<PropertyValueField def={numDef} value={-2.5} onChange={() => {}} />);
    expect(html).toContain('inputMode="decimal"');
    expect(html).toContain('value="-2.5"');
  });
});
