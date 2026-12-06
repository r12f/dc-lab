import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { defaultFibers } from '../../domain/optics/connectors';
import type { CableEnd } from '../../domain/optics/types';
import { findByLabel, render, setInputValue } from '../../test/ui';
import { CableEndFields } from './cable-end-fields';

describe('CableEndFields', () => {
  it('clears hidden gender and fibers when switching connector from multi-fiber MPO-12 to duplex LC', async () => {
    let latestEnd: CableEnd = {
      count: 1,
      connector: 'MPO-12',
      fibers: 12,
      gender: 'female',
    };

    function Harness() {
      const [end, setEnd] = useState<CableEnd>(latestEnd);
      return (
        <CableEndFields
          title="A end"
          end={end}
          fiber={true}
          onChange={(next) => {
            latestEnd = next;
            setEnd(next);
          }}
        />
      );
    }

    const { container } = await render(<Harness />);
    expect(container.textContent).toContain('Gender');

    const connectorInput = findByLabel(container, 'Connector', 'input', { exact: true })!;
    expect(connectorInput).toBeDefined();
    setInputValue(connectorInput, 'LC');

    expect(latestEnd.connector).toBe('LC');
    expect('gender' in latestEnd).toBe(false);
    expect(latestEnd.fibers).toBeUndefined();
    expect(defaultFibers(latestEnd.connector)).toBe(2);
    expect(container.textContent).not.toContain('Gender');
  });
});
