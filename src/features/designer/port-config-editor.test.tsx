import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { resolvePort } from '../../domain/device/port-settings';
import { device, library, portGroup } from '../../test/builders';
import { PortConfigEditor } from './port-config-editor';

describe('PortConfigEditor port bounds', () => {
  it('rejects out-of-range port indices in resolvePort and renders empty markup', () => {
    const sw32 = device({
      id: 'sw-32',
      name: '32x800G OSFP Switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 32, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw32] });
    const p32 = newPlacement('p-sw2', sw32.id, 'SW2', { kind: 'rack', position: 5, face: 'front' });

    expect(resolvePort(lib, sw32, 'osfp/32')).toBeDefined();
    expect(resolvePort(lib, sw32, 'osfp/64')).toBeUndefined();
    expect(resolvePort(lib, sw32, 'osfp/0')).toBeUndefined();

    const phantomHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={sw32} placement={p32} portRef="osfp/64" onChange={() => {}} />,
    );
    expect(phantomHtml).toBe('');
  });
});
