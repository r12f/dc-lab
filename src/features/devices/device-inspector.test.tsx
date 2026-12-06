import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasPort } from '../../domain/device/ports';
import { pruneDeviceProfileSettings } from '../../domain/device/port-settings';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { DeviceDefinition } from '../../domain/device/types';
import * as downloadMod from '../../io/download';
import { library } from '../../test/builders';
import { clickButton, findByLabel, render, setInputValue, setSelectValue } from '../../test/ui';
import { DeviceInspector } from './device-inspector';
import { PortGroupsEditor } from './port-groups-editor';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DeviceInspector', () => {
  it('prunes out-of-range, passive, and removed group overrides while reconciling selectedPorts', async () => {
    const lib = library();
    let sw: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('sw-custom'),
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: { data: { mode: '2x400G', reach: '2xDR4' } },
          overrides: {
            'data/2': { reach: '' },
            'data/32': { reach: '', opticId: '' },
          },
        },
      ],
    };
    let selected = new Set<string>(['data/32']);

    function Harness() {
      const [dev, setDev] = useState<DeviceDefinition>(sw);
      const [sel, setSel] = useState<Set<string>>(selected);
      return (
        <DeviceInspector
          lib={lib}
          device={dev}
          onChange={(next) => {
            const pruned = pruneDeviceProfileSettings(next);
            const nextSel = new Set([...sel].filter((r) => hasPort(pruned, r)));
            sw = pruned;
            selected = nextSel;
            setDev(pruned);
            setSel(nextSel);
          }}
          profileId={undefined}
          onProfileChange={() => {}}
          selectedPorts={sel}
          onSelectPorts={(refs) => {
            const nextSel = new Set(refs);
            selected = nextSel;
            setSel(nextSel);
          }}
        />
      );
    }

    const view = await render(<Harness />);
    expect(view.container.textContent).toContain('Port data/32');
    expect(view.container.textContent).toContain('Port overrides (2)');

    const countInput = findByLabel(view.container, 'Count', 'input')!;
    setInputValue(countInput, '4');
    act(() => countInput.blur());
    expect(sw.ports[0]!.count).toBe(4);
    expect(sw.breakoutProfiles[0]!.overrides).toEqual({ 'data/2': { reach: '' } });
    expect(selected.has('data/32')).toBe(false);
    expect(view.container.textContent).not.toContain('Port data/32');
    expect(view.container.textContent).toContain('Port overrides (1)');
    expect(view.container.textContent).toContain('Click ports on the canvas to configure them.');

    let passiveAttempt: DeviceDefinition = sw;
    const editorView = await render(
      <PortGroupsEditor
        device={sw}
        onChange={(next) => {
          passiveAttempt = next;
        }}
      />,
    );
    const formFactorSelect = findByLabel(editorView.container, 'Form factor', 'select')!;
    setSelectValue(formFactorSelect, 'MPO-12');
    expect(passiveAttempt.breakoutProfiles[0]!.groupDefaults).toEqual({});
    expect(passiveAttempt.breakoutProfiles[0]!.overrides).toEqual({});
    editorView.unmount();

    selected = new Set(['data/2']);
    const removeView = await render(<Harness />);
    clickButton(removeView.container, 'Remove group');
    expect(sw.ports.some((p) => p.id === 'data')).toBe(false);
    expect(sw.breakoutProfiles[0]!.groupDefaults).toEqual({});
    expect(sw.breakoutProfiles[0]!.overrides).toEqual({});
    expect(removeView.container.textContent).not.toContain('Port overrides');
    expect(removeView.container.textContent).not.toContain('Select ports from a single group.');
    expect(removeView.container.textContent).toContain('Click ports on the canvas to configure them.');
  });

  it('omits runtime-derived passThroughOf twin groups when clicking Export device JSON', async () => {
    const rawPatchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('new-patch-panel');
    const lib = library({ devices: [rawPatchPanel] });
    const resolvedPatchPanel = lib.devices.get('new-patch-panel')!;
    expect(resolvedPatchPanel.ports.map((g) => ({ id: g.id, passThroughOf: g.passThroughOf }))).toEqual([
      { id: 'mpo', passThroughOf: undefined },
      { id: 'mpo-r', passThroughOf: 'mpo' },
    ]);

    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const { container } = await render(
      <DeviceInspector
        lib={lib}
        device={resolvedPatchPanel}
        onChange={() => {}}
        onProfileChange={() => {}}
        selectedPorts={new Set()}
        onSelectPorts={() => {}}
      />,
    );
    clickButton(container, 'Export device JSON');

    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.filename).toBe('new-patch-panel.json');
    const exported = JSON.parse(downloads[0]!.text) as { schema: string; ports: { id: string; passThroughOf?: string }[] };
    expect(Object.keys(exported)[0]).toBe('schema');
    expect(exported.schema).toBe('dc-lab/device@1');
    expect(exported.ports.map((p) => p.id)).toEqual(['mpo']);
    expect(exported.ports.some((p) => 'passThroughOf' in p)).toBe(false);
  });
});
