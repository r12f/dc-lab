import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { findProfile } from '../../../domain/device/breakout';
import { resolvePort } from '../../../domain/device/port-settings';
import { DEVICE_TEMPLATES } from '../../../domain/device/templates';
import { newOptic } from '../../../domain/optics/factory';
import { library } from '../../../test/builders';
import { DeviceDrawing } from './device-drawing';

describe('DeviceDrawing', () => {
  it('renders populated ELSFP laser module details when configured and omits them on empty cages', () => {
    const laser = {
      ...newOptic('elsfp-raw-800g', 'module'),
      name: 'Acme Raw 800G ELSFP 12W',
      formFactor: 'ELSFP',
      powerW: 12,
    };
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-switch');
    cpo.ports = cpo.ports.map((g) => (g.id === 'els' ? { ...g, count: 8 } : g));
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: { els: { opticId: laser.id } },
        overrides: {},
      },
    ];
    const lib = library({ optics: [laser], devices: [cpo] });
    const profile = findProfile(cpo);

    const populatedSvg = renderToStaticMarkup(
      <DeviceDrawing
        device={cpo}
        ctx={{ lib, resolve: (ref) => resolvePort(lib, cpo, ref, profile), selectedPorts: new Set() }}
      />,
    );
    expect(populatedSvg).toContain('Module Acme Raw 800G ELSFP 12W');
    expect(populatedSvg).toContain('ELS 12W');

    const emptyCpo = {
      ...cpo,
      breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
    };
    const emptySvg = renderToStaticMarkup(
      <DeviceDrawing
        device={emptyCpo}
        ctx={{ lib, resolve: (ref) => resolvePort(lib, emptyCpo, ref, findProfile(emptyCpo)), selectedPorts: new Set() }}
      />,
    );
    expect(emptySvg).not.toContain('ELS 12W');
  });
});
