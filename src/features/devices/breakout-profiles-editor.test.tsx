import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { withPassThrough } from '../../domain/device/ports';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { DeviceDefinition } from '../../domain/device/types';
import { library } from '../../test/builders';
import { clickButton, render } from '../../test/ui';
import { BreakoutProfilesEditor } from './breakout-profiles-editor';

describe('BreakoutProfilesEditor', () => {
  const lib = library();

  it('omits 1x0G and Reach (fiber engine) on passive patch panels while keeping CPO engine and ELSFP controls', () => {
    const patchPanel = withPassThrough(DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('patch-1'));
    const patchHtml = renderToStaticMarkup(
      <BreakoutProfilesEditor
        lib={lib}
        device={patchPanel}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set(['mpo/1'])}
        onSelectPorts={() => {}}
      />,
    );
    expect(patchHtml).toContain('Passive fiber ports have no speed or reach settings.');
    expect(patchHtml).toContain('No configurable port groups.');
    expect(patchHtml).not.toContain('1x0G');
    expect(patchHtml).not.toContain('Speed / breakout');
    expect(patchHtml).not.toContain('Reach (fiber engine)');
    expect(patchHtml).not.toContain('>MPO (rear)<');

    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-1');
    const cpoHtml = renderToStaticMarkup(
      <BreakoutProfilesEditor
        lib={lib}
        device={cpo}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set()}
        onSelectPorts={() => {}}
      />,
    );
    expect(cpoHtml).toContain('Speed / breakout');
    expect(cpoHtml).toContain('Reach (CPO engine)');
    expect(cpoHtml).toContain('Laser module (ELSFP)');
    expect(cpoHtml).not.toContain('Reach (fiber engine)');
  });

  it('prompts when multiple valid groups are selected and lets orphan overrides be cleared cleanly', async () => {
    const freshSw = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('sw-multi');
    const multiGroupHtml = renderToStaticMarkup(
      <BreakoutProfilesEditor
        lib={lib}
        device={freshSw}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set(['data/1', 'service/1'])}
        onSelectPorts={() => {}}
      />,
    );
    expect(multiGroupHtml).toContain('Select ports from a single group.');

    let importedSw: DeviceDefinition = {
      ...freshSw,
      breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: { 'ghost/99': { opticId: '' } } }],
    };
    const { container } = await render(
      <BreakoutProfilesEditor
        lib={lib}
        device={importedSw}
        onChange={(next) => {
          importedSw = next;
        }}
        onProfileChange={() => {}}
        selectedPorts={new Set(['ghost/99'])}
        onSelectPorts={() => {}}
      />,
    );
    expect(container.textContent).toContain('Port ghost/99 (missing port)');
    expect(container.textContent).not.toContain('Select ports from a single group.');
    clickButton(container, 'Clear overrides');
    expect(importedSw.breakoutProfiles[0]!.overrides).toEqual({});
  });
});
