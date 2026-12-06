import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizePortGroup, withPassThrough } from '../domain/device/ports';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { newOptic, withOpticFormFactor } from '../domain/optics/factory';
import { library } from '../test/builders';
import { PortSettingFields } from './port-setting-fields';

describe('PortSettingFields', () => {
  it('filters ELSFP laser modules by cage heat sink and marks incompatible selections', () => {
    const uiElsfp = {
      ...withOpticFormFactor(newOptic('elsfp-ui', 'module'), 'ELSFP'),
      name: 'Acme ELSFP Laser 12W',
      powerW: 12,
    };
    const rawSpeedElsfp = {
      ...newOptic('elsfp-raw-800g', 'module'),
      name: 'Acme Raw 800G ELSFP 12W',
      formFactor: 'ELSFP',
      powerW: 12,
    };
    const ihsElsfp = {
      ...uiElsfp,
      id: 'elsfp-ihs',
      name: 'Acme ELSFP IHS 14W',
      heatSink: 'IHS' as const,
      powerW: 14,
    };

    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-switch');
    const lib = library({ optics: [uiElsfp, rawSpeedElsfp, ihsElsfp], devices: [cpo] });
    const elsGroup = cpo.ports.find((g) => g.id === 'els')!;

    const rhsHtml = renderToStaticMarkup(
      <PortSettingFields profile lib={lib} group={elsGroup} value={{}} onChange={() => {}} />,
    );
    expect(rhsHtml).toContain('ELSFP external laser source');
    expect(rhsHtml).toContain('Acme ELSFP Laser 12W');
    expect(rhsHtml).toContain('Acme Raw 800G ELSFP 12W');
    expect(rhsHtml).not.toContain('Acme ELSFP IHS 14W');

    const ihsGroup = normalizePortGroup({ ...elsGroup, heatSink: 'IHS' });
    expect(ihsGroup.heatSink).toBe('IHS');
    const ihsHtml = renderToStaticMarkup(
      <PortSettingFields profile lib={lib} group={ihsGroup} value={{ opticId: rawSpeedElsfp.id }} onChange={() => {}} />,
    );
    expect(ihsHtml).toContain('Acme ELSFP IHS 14W');
    expect(ihsHtml).toContain('Acme Raw 800G ELSFP 12W (incompatible)');
    expect(ihsHtml).not.toContain('ELSFP external laser source');
  });

  it('offers matching cables without 1x0G or Reach (fiber engine) for passive fiber groups in Rack Designer mode', () => {
    const patchPanel = withPassThrough(DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('patch-1'));
    const lib = library({ devices: [patchPanel] });
    const html = renderToStaticMarkup(
      <PortSettingFields lib={lib} group={patchPanel.ports[0]!} value={{}} onChange={() => {}} />,
    );
    expect(html).toContain('Connector Type: MPO-12');
    expect(html).toContain('Cable (fits MPO-12)');
    expect(html).not.toContain('1x0G');
    expect(html).not.toContain('Reach (fiber engine)');
  });
});
