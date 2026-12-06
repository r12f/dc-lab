import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { DeviceDefinition } from '../../domain/device/types';
import { serializeDevice } from '../../domain/project/serializer';
import { clickButton, render } from '../../test/ui';
import { PowerInputForm } from './power-input-form';

describe('PowerInputForm', () => {
  it('adds and removes PDU input feed cleanly when Category is PDU and omits pdu on serializeDevice', async () => {
    let pduDev: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'blank')!.build('pdu-blank'),
      category: 'pdu',
      power: { typicalW: 10, maxW: 20, capacityW: 11000 },
    };

    function Harness() {
      const [dev, setDev] = useState<DeviceDefinition>(pduDev);
      return (
        <PowerInputForm
          device={dev}
          onChange={(next) => {
            pduDev = next;
            setDev(next);
          }}
        />
      );
    }

    const { container } = await render(<Harness />);
    clickButton(container, '+ PDU input');
    expect(pduDev.pdu).toEqual({ phases: 3, voltageV: 415, inputCurrentA: 32, inputPlug: 'IEC 60309 32A' });

    clickButton(container, 'Remove PDU input');
    expect(pduDev.pdu).toBeUndefined();
    expect('pdu' in pduDev).toBe(false);
    expect(JSON.parse(serializeDevice(pduDev))).not.toHaveProperty('pdu');
    expect(container.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
      '+ PSUs',
      '+ PDU input',
    ]);
  });
});
