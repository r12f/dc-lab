import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { DeviceDefinition } from '../../domain/device/types';
import { serializeDevice } from '../../domain/project/serializer';
import { device } from '../../test/builders';
import { clickButton, findByLabel, render, setInputValue } from '../../test/ui';
import { PowerInputForm } from './power-input-form';

describe('PowerInputForm', () => {
  it('clamps negative Voltage V and Input A entries to 0 and preserves positive multi-digit input', async () => {
    let pduDevice = device({
      id: 'acme-3ph-pdu',
      name: 'Acme 3-Phase Rack PDU',
      category: 'pdu',
      height: { units: 0 },
      pdu: { phases: 3, voltageV: 415, inputCurrentA: 60, inputPlug: 'IEC 60309 60A' },
    });

    const view = await render(<PowerInputForm device={pduDevice} onChange={() => {}} />);
    const renderForm = () => {
      view.rerender(
        <PowerInputForm
          device={pduDevice}
          onChange={(next) => {
            pduDevice = next;
            renderForm();
          }}
        />,
      );
    };
    renderForm();

    const voltageInput = findByLabel(view.container, 'Voltage V', 'input', { exact: true })!;
    const currentInput = findByLabel(view.container, 'Input A', 'input', { exact: true })!;
    expect(voltageInput.getAttribute('min')).toBe('0');
    expect(currentInput.getAttribute('min')).toBe('0');

    act(() => voltageInput.focus());
    setInputValue(voltageInput, '-415');
    expect(voltageInput.value).toBe('0');
    expect(pduDevice.pdu?.voltageV).toBe(0);
    act(() => voltageInput.blur());

    act(() => currentInput.focus());
    setInputValue(currentInput, '-60');
    expect(currentInput.value).toBe('0');
    expect(pduDevice.pdu?.inputCurrentA).toBe(0);
    act(() => currentInput.blur());

    act(() => voltageInput.focus());
    setInputValue(voltageInput, '');
    setInputValue(voltageInput, '415');
    expect(pduDevice.pdu?.voltageV).toBe(415);
    act(() => voltageInput.blur());

    act(() => currentInput.focus());
    setInputValue(currentInput, '');
    setInputValue(currentInput, '60');
    expect(pduDevice.pdu?.inputCurrentA).toBe(60);
    act(() => currentInput.blur());
  });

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
