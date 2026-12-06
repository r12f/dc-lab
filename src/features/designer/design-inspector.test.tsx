import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newPlacement } from '../../domain/design/placement';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { DesignInspector } from './design-inspector';
import type { DesignEditor } from './use-design-editor';

const noopEditor = {} as DesignEditor;

describe('DesignInspector', () => {
  it('lists unmounted side-element devices on the placement tab so users can select or remove them', () => {
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const rackWithoutLeftBay = rackFrame({
      ...structuredClone(baseRack),
      id: 'rack-no-left-bay',
      sideElements: baseRack.sideElements.filter((e) => e.id !== 'pdu-bay-l'),
    });
    const pdu = device({ id: 'pdu-9kw', name: '0U Single-Phase PDU 9kW', category: 'pdu', height: { units: 0 } });
    const lib = library({ devices: [pdu], racks: [rackWithoutLeftBay] });
    const design = rackDesign({
      id: 'd-unmounted',
      templateId: rackWithoutLeftBay.id,
      placements: [newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })],
    });

    const html = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={design}
        editor={noopEditor}
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(html).toContain('Unmounted devices');
    expect(html).toContain('PDU1 · 0U Single-Phase PDU 9kW ⚠');
  });
});
