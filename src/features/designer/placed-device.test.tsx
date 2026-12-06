import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { rackGeometry } from '../../drawing/rack-geometry';
import { device, library, project, rackDesign, rackFrame } from '../../test/builders';
import { click, clickButton, renderModule } from '../../test/ui';
import { PlacedDevice, placementRect } from './placed-device';
import { estimateElevationTextWidth, RackElevation } from './rack-elevation';

function extractDeviceTextAndRect(html: string) {
  const rectMatch = /<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/.exec(html);
  const textMatch = /<text\b([^>]*)>([^<]*)<\/text>/.exec(html);
  const titleMatch = /<title>([^<]*)<\/title>/.exec(html);
  expect(rectMatch, 'Expected device rect').toBeTruthy();
  expect(textMatch, 'Expected device label text').toBeTruthy();
  const textAttrs = textMatch![1]!;
  return {
    rect: {
      x: Number(rectMatch![1]),
      y: Number(rectMatch![2]),
      w: Number(rectMatch![3]),
      h: Number(rectMatch![4]),
    },
    text: textMatch![2]!,
    textX: Number(/\bx="([^"]+)"/.exec(textAttrs)?.[1] ?? NaN),
    fontSize: Number(/\bfont-size="([^"]+)"/.exec(textAttrs)?.[1] ?? 10),
    fontWeight: Number(/\bfont-weight="([^"]+)"/.exec(textAttrs)?.[1] ?? 400),
    title: titleMatch?.[1] ?? '',
  };
}

describe('PlacedDevice elevation label fitting', () => {
  const gpuTray = device({
    id: 'gpu-tray',
    name: '1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)',
    category: 'server',
    height: { units: 1 },
    depthMm: 800,
  });
  const oobSwitch = device({
    id: 'oob-busbar',
    name: '48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)',
    category: 'switch',
    height: { units: 1 },
    depthMm: 600,
  });
  const shortSwitch = device({
    id: 'sw-short',
    name: '64x800G OSFP Switch (2PSU)',
    category: 'switch',
    height: { units: 1 },
    depthMm: 600,
  });
  const repTray = device({
    id: 'rep-tray',
    name: '1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)',
    category: 'server',
    height: { units: 1 },
    repeatable: true,
  });
  const pdu0u = device({
    id: 'pdu-0u',
    name: '0U 3-Phase PDU 34.6kW 415V 60A',
    category: 'pdu',
    height: { units: 0 },
  });
  const sidePanel = device({
    id: 'spp-2u',
    name: '2RU High-Density MPO-12F Patch Panel Assembly',
    category: 'sidepod-patch-panel',
    height: { units: 2 },
  });
  const rack = rackFrame({
    id: 'rack-600',
    widthMm: 600,
    depthMm: 1000,
    units: 48,
    sideElements: [
      {
        id: 'pdu-l',
        name: 'PDU L',
        side: 'left',
        widthMm: 60,
        depthMm: 100,
        weightKg: 5,
        faces: 'rear',
        accepts: ['pdu'],
        slots: [{ position: 1, units: 2 }],
      },
      {
        id: 'pod-wide',
        name: 'Sidepod Wide',
        side: 'right',
        widthMm: 260,
        depthMm: 400,
        weightKg: 10,
        faces: 'front',
        slots: [{ position: 1, units: 2 }],
      },
      {
        id: 'pod-narrow',
        name: 'Sidepod Narrow',
        side: 'right',
        widthMm: 90,
        depthMm: 400,
        weightKg: 10,
        faces: 'front',
        slots: [{ position: 10, units: 2 }],
      },
    ],
  });
  const geo = rackGeometry(rack, 0);

  it('shortens overflowing rack-mounted device labels to fit inside the device box while keeping short labels and tooltips intact', () => {
    const gpuP = newPlacement('p-gpu', gpuTray.id, 'GPU01', { kind: 'rack', position: 10, face: 'front' });
    const oobP = newPlacement('p-oob', oobSwitch.id, 'OOB2', { kind: 'rack', position: 48, face: 'front' });
    const shortP = newPlacement('p-sw', shortSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' });

    const gpuOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={gpuP} device={gpuTray} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(gpuOut.text).toMatch(/^GPU01 · .+…$/);
    expect(estimateElevationTextWidth(gpuOut.text, gpuOut.fontSize, gpuOut.fontWeight)).toBeLessThanOrEqual(gpuOut.rect.w);
    expect(gpuOut.title).toBe('GPU01 — 1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)');

    const oobOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={oobP} device={oobSwitch} rack={rack} geo={geo} selected={false} ghost={true} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(oobOut.text).toMatch(/^OOB2 · .+…$/);
    expect(estimateElevationTextWidth(oobOut.text, oobOut.fontSize, oobOut.fontWeight)).toBeLessThanOrEqual(oobOut.rect.w);

    const shortOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={shortP} device={shortSwitch} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(shortOut.text).toBe('SW1 · 64x800G OSFP Switch (2PSU)');
    expect(estimateElevationTextWidth(shortOut.text, shortOut.fontSize, shortOut.fontWeight)).toBeLessThanOrEqual(shortOut.rect.w);
  });

  it('preserves repeat count suffix when truncating repeatable rack devices and truncates overly long placement labels', () => {
    const repP = { ...newPlacement('p-rep', repTray.id, 'SRV1', { kind: 'rack', position: 5, face: 'front' }), repeat: 4 };
    const repOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={repP} device={repTray} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(repOut.text).toMatch(/^SRV1 · .+… ×4$/);
    expect(estimateElevationTextWidth(repOut.text, repOut.fontSize, repOut.fontWeight)).toBeLessThanOrEqual(repOut.rect.w);

    const hugeLabelP = newPlacement(
      'p-huge',
      shortSwitch.id,
      'VERY-LONG-PLACEMENT-IDENTIFIER-THAT-EXCEEDS-THE-RACK-WIDTH-BY-ITSELF',
      { kind: 'rack', position: 12, face: 'front' },
    );
    const hugeOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={hugeLabelP} device={shortSwitch} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(hugeOut.text).toMatch(/^VERY-LONG-.+…$/);
    expect(estimateElevationTextWidth(hugeOut.text, hugeOut.fontSize, hugeOut.fontWeight)).toBeLessThanOrEqual(hugeOut.rect.w);
  });

  it('fits horizontal and vertical side-mounted labels inside their slot bounds', () => {
    const wideP = newPlacement('p-wide', sidePanel.id, 'PP1', { kind: 'side', elementId: 'pod-wide', slot: 1 });
    const wideOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={wideP} device={sidePanel} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(wideOut.text).toMatch(/^PP1 · .+…$/);
    expect(estimateElevationTextWidth(wideOut.text, wideOut.fontSize, wideOut.fontWeight)).toBeLessThanOrEqual(wideOut.rect.w);

    const narrowP = newPlacement('p-narrow', sidePanel.id, 'PP2', { kind: 'side', elementId: 'pod-narrow', slot: 1 });
    const narrowOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={narrowP} device={sidePanel} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(narrowOut.text).toBe('PP2');
    expect(estimateElevationTextWidth(narrowOut.text, narrowOut.fontSize, narrowOut.fontWeight)).toBeLessThanOrEqual(narrowOut.rect.w);

    const vertLongP = newPlacement('p-vert', pdu0u.id, 'PDU-REAR-LEFT-01', { kind: 'side', elementId: 'pdu-l', slot: 1 });
    const vertRect = placementRect(vertLongP, pdu0u, rack, geo);
    const vertOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice placement={vertLongP} device={pdu0u} rack={rack} geo={geo} selected={false} ghost={false} dragging={false} onPointerDown={() => {}} />
        </svg>,
      ),
    );
    expect(vertOut.text.endsWith('…')).toBe(true);
    expect(estimateElevationTextWidth(vertOut.text, vertOut.fontSize, vertOut.fontWeight)).toBeLessThanOrEqual(vertRect.h - 2);
  });

  it('keeps 1U error-badged device labels clear of the red alert badge and bounds every label in RackElevation', () => {
    const errP = newPlacement('p-err', gpuTray.id, 'GPU01', { kind: 'rack', position: 10, face: 'front' });
    const errOut = extractDeviceTextAndRect(
      renderToStaticMarkup(
        <svg>
          <PlacedDevice
            placement={errP}
            device={gpuTray}
            rack={rack}
            geo={geo}
            selected={false}
            ghost={false}
            dragging={false}
            issues={['Overlaps GPU02']}
            onPointerDown={() => {}}
          />
        </svg>,
      ),
    );
    const estW = estimateElevationTextWidth(errOut.text, errOut.fontSize, errOut.fontWeight);
    const badgeLeftX = errOut.rect.x + errOut.rect.w + 1 - 14.5;
    expect(errOut.textX + estW / 2).toBeLessThanOrEqual(badgeLeftX);
    expect(errOut.textX - estW / 2).toBeGreaterThanOrEqual(errOut.rect.x);

    const lib = library({ devices: [gpuTray, oobSwitch, shortSwitch], racks: [rack] });
    const design = rackDesign({
      id: 'd-nvl',
      templateId: rack.id,
      placements: [
        newPlacement('g1', gpuTray.id, 'GPU01', { kind: 'rack', position: 8, face: 'front' }),
        newPlacement('o2', oobSwitch.id, 'OOB2', { kind: 'rack', position: 48, face: 'front' }),
        newPlacement('s1', shortSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    });
    const html = renderToStaticMarkup(
      <RackElevation lib={lib} design={design} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
    );
    const labelTexts = [...html.matchAll(/<g style="cursor:grab"[^>]*>[\s\S]*?<text\b[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]!);
    expect(labelTexts).toHaveLength(6);
    for (const label of labelTexts) {
      expect(estimateElevationTextWidth(label, 10, 600)).toBeLessThanOrEqual(geo.bodyW - 2);
    }
  });

  it('emits shortened in-box device labels in standalone Export SVG', async () => {
    const design = rackDesign({
      id: 'd-export',
      name: 'Compute Rack',
      templateId: rack.id,
      placements: [
        newPlacement('g1', gpuTray.id, 'GPU18', { kind: 'rack', position: 34, face: 'front' }),
        newPlacement('o2', oobSwitch.id, 'OOB2', { kind: 'rack', position: 48, face: 'front' }),
      ],
    });
    const view = await renderModule(
      async () => {
        const { DesignerModule } = await import('./designer-module');
        return <DesignerModule />;
      },
      {
        project: project({ devices: [gpuTray, oobSwitch], racks: [rack], rackDesigns: [design] }),
        tab: 'designer',
      },
    );

    const designItem = view.container.queryAll(
      (el) => el.classList.contains('sidebar-item') && el.textContent.includes('Compute Rack'),
    )[0]!;
    click(designItem);

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:placed-device-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      clickButton(view.container, 'Export SVG');
      expect(exportedBlobs).toHaveLength(1);
      const xml = await exportedBlobs[0]!.text();
      expect(xml).not.toContain('>GPU18 · 1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)<');
      expect(xml).not.toContain('>OOB2 · 48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)<');
      expect(xml).toContain('GPU18 — 1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)');
      const exportedLabels = [...xml.matchAll(/<text\b[^>]*text-anchor="middle"[^>]*>([^<]+)<\/text>/g)]
        .map((m) => m[1]!)
        .filter((t) => t.startsWith('GPU18 · ') || t.startsWith('OOB2 · '));
      expect(exportedLabels).toHaveLength(4);
      for (const label of exportedLabels) {
        expect(label.endsWith('…')).toBe(true);
        expect(estimateElevationTextWidth(label, 10, 600)).toBeLessThanOrEqual(geo.bodyW - 2);
      }
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });
});
