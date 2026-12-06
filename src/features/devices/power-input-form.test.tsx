import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { device } from '../../test/builders';
import { findByLabel, render, setInputValue } from '../../test/ui';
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
});
