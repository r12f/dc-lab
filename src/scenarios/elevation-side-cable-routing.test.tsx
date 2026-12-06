import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Rect } from '../drawing/rack-geometry';
import { DesignerModule } from '../features/designer/designer-module';
import { DevicesModule } from '../features/devices/devices-module';
import { device, portGroup, project } from '../test/builders';
import { FakeElement } from '../test/dom';
import { click, clickButton, renderModule, setInputValue, setSelectValue } from '../test/ui';

interface Segment {
  readonly a: [number, number];
  readonly b: [number, number];
}

function parseSvgPathSegments(d: string): Segment[] {
  const out: Segment[] = [];
  for (const sub of d
    .split('M')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const pts = sub.split('L').map((pair): [number, number] => {
      const [x, y] = pair.split(',').map(Number);
      return [x!, y!];
    });
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-6) out.push({ a, b });
    }
  }
  return out;
}

function segmentEntersRectInterior(seg: Segment, r: Rect, eps = 0.25): boolean {
  const xMin = r.x + eps;
  const xMax = r.x + r.w - eps;
  const yMin = r.y + eps;
  const yMax = r.y + r.h - eps;
  if (xMin >= xMax || yMin >= yMax) return false;
  const dx = seg.b[0] - seg.a[0];
  const dy = seg.b[1] - seg.a[1];
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q > 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  if (
    !clip(-dx, seg.a[0] - xMin) ||
    !clip(dx, xMax - seg.a[0]) ||
    !clip(-dy, seg.a[1] - yMin) ||
    !clip(dy, yMax - seg.a[1])
  ) {
    return false;
  }
  return t1 - t0 > 1e-6;
}

function setSelectByLabel(scope: FakeElement, labelText: string, optionPredicate: (opt: FakeElement) => boolean): void {
  const lbl = scope.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
        el.childNodes[0]?.textContent?.trim() === labelText),
  )[0];
  expect(lbl, `Expected label "${labelText}"`).toBeDefined();
  const sel = lbl!.querySelector('select')!;
  const opt = sel.options.find(optionPredicate);
  expect(opt, `Expected option in "${labelText}"`).toBeDefined();
  setSelectValue(sel, opt!.value);
}

function setInputByLabel(scope: FakeElement, labelText: string, value: string): void {
  const getInput = () => {
    const lbl = scope.queryAll(
      (el) =>
        el.tagName === 'LABEL' &&
        (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
          el.childNodes[0]?.textContent?.trim() === labelText),
    )[0];
    expect(lbl, `Expected input label "${labelText}"`).toBeDefined();
    return lbl!.querySelector('input')!;
  };
  const inp = getInput();
  act(() => {
    inp.focus();
  });
  setInputValue(inp, value);
  act(() => {
    getInput().blur();
  });
}

describe('Elevation side-bay cable routing and SVG export flow', () => {
  it('renders obstacle-free REAR elevation cable polylines and exports clean standalone SVG', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:sidepod-routing-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      const srv = device({
        id: 'srv-2u-flow',
        name: '2U Server',
        category: 'server',
        height: { units: 2 },
        psus: { count: 2, inlet: 'C14', ratedW: 1200 },
        ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'rear' })],
        breakoutProfiles: [
          { id: 'default', name: 'Default', groupDefaults: { qsfp28: { opticId: 'qsfp28-100g-psm4' } }, overrides: {} },
        ],
      });
      const pdu = device({
        id: 'pdu-1ph-flow',
        name: '0U Single-Phase PDU 9kW 240V',
        category: 'pdu',
        height: { units: 0 },
        ports: [
          portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 12, bank: 'A', phase: 'L1', breakerA: 20 }),
        ],
      });

      const view = await renderModule(<DevicesModule />, {
        project: project({ devices: [srv, pdu] }),
        tab: 'devices',
      });

      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      click(
        view.doc.body.queryAll(
          (el) => el.classList.contains('menu-item') && el.textContent.startsWith('Patch / Fiber Housing'),
        )[0]!,
      );
      const devInspector = view.container.querySelector('.inspector')!;
      setInputByLabel(devInspector, 'Name', 'Acme 2RU Sidepod Panel');
      setSelectByLabel(devInspector, 'Category', (o) => o.value === 'sidepod-patch-panel');
      setInputByLabel(devInspector, 'Height', '2');
      act(() => {
        const mpoDetails = view.container.queryAll((el) => el.tagName === 'DETAILS' && el.textContent.includes('MPO'))[0]!;
        mpoDetails.open = true;
        mpoDetails.dispatch('toggle', { bubbles: false });
      });
      setInputByLabel(view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!, 'Count', '4');
      setSelectByLabel(
        view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!,
        'Takes cable connector',
        (o) => o.value === 'female',
      );
      setSelectByLabel(
        view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!,
        'Other face takes',
        (o) => o.value === 'female',
      );

      view.getState().setTab('designer');
      view.rerender(<DesignerModule />);
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      setSelectByLabel(view.container, 'Rack template', (o) => o.textContent.trim() === 'Network Rack 48RU (w/ Sidepods)');
      clickButton(view.container, 'Create');

      const dblClickPalette = (name: string) => {
        const item = view.container.queryAll(
          (el) =>
            el.classList.contains('palette-item') &&
            (el.querySelector('span')?.textContent?.trim() === name || el.textContent.includes(name)),
        )[0];
        expect(item, `Expected palette item "${name}"`).toBeDefined();
        act(() => {
          item!.dispatch('dblclick', { bubbles: true });
        });
      };

      dblClickPalette(srv.name);
      clickButton(view.container.querySelector('.inspector')!, 'Device');
      setInputByLabel(view.container.querySelector('.inspector')!, 'Bottom unit', '47');
      dblClickPalette(pdu.name);
      dblClickPalette(pdu.name);
      dblClickPalette('Acme 2RU Sidepod Panel');
      dblClickPalette('Acme 2RU Sidepod Panel');

      click(
        view.container
          .querySelector('.inspector')!
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Cables'))[0]!,
      );

      const addRun = (cableSub: string, devA: string, portA: string, devB: string, portB: string) => {
        clickButton(view.container.querySelector('.inspector')!, '+ Cable');
        const openCard = () => view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
        setSelectByLabel(openCard(), 'Cable', (o) => o.textContent.includes(cableSub));
        setSelectByLabel(openCard(), 'A device', (o) => o.textContent.includes(devA));
        setSelectByLabel(openCard(), 'B device', (o) => o.textContent.includes(devB));
        setSelectByLabel(openCard(), 'Route', (o) => o.value === 'left');
        for (const [which, portVal] of [
          [0, portA],
          [1, portB],
        ] as const) {
          const portLabels = openCard().queryAll(
            (el) =>
              el.tagName === 'LABEL' &&
              (el.querySelector('.field-label')?.textContent?.trim() === 'Port' ||
                el.childNodes[0]?.textContent?.trim() === 'Port'),
          );
          const sel = portLabels[which]!.querySelector('select')!;
          const opt = sel.options.find((o) => o.value === portVal);
          expect(opt, `Expected port "${portVal}"`).toBeDefined();
          setSelectValue(sel, opt!.value);
        }
      };

      addRun('C13-C14 power cord', 'PDU1', 'bank-a-c13/1', 'SRV1', 'psu/1');
      addRun('C13-C14 power cord', 'PDU2', 'bank-a-c13/1', 'SRV1', 'psu/2');
      addRun('MPO-12F to MPO-12F SMF patch', 'SPP1', 'mpo-r/2', 'SRV1', 'qsfp28/1');
      addRun('MPO-12F to MPO-12F SMF patch', 'SPP1', 'mpo-r/1', 'SPP2', 'mpo-r/1');

      expect(view.container.querySelector('.toolbar-msg.error')).toBeNull();

      const svg = view.container.querySelector('.drawing')!;
      const rearGroup = svg.childNodes
        .filter((ch): ch is FakeElement => ch instanceof FakeElement && ch.tagName.toUpperCase() === 'G')
        .find((g) => g.queryAll((n) => n.tagName.toUpperCase() === 'TEXT' && n.textContent.endsWith('— rear')).length > 0)!;
      expect(rearGroup).toBeDefined();

      const hitPaths = rearGroup.queryAll(
        (n) => n.tagName.toUpperCase() === 'PATH' && n.getAttribute('stroke') === 'transparent',
      );
      expect(hitPaths).toHaveLength(4);

      const deviceRects = ['SRV1', 'PDU1', 'PDU2', 'SPP1', 'SPP2'].map((tag) => {
        const txt = rearGroup.queryAll(
          (n) => n.tagName.toUpperCase() === 'TEXT' && (n.textContent === tag || n.textContent.startsWith(`${tag} ·`)),
        )[0]!;
        const r = (txt.parentNode as FakeElement).querySelector('rect')!;
        return {
          tag,
          rect: {
            x: Number(r.getAttribute('x')),
            y: Number(r.getAttribute('y')),
            w: Number(r.getAttribute('width')),
            h: Number(r.getAttribute('height')),
          },
        };
      });

      for (const hp of hitPaths) {
        const segs = parseSvgPathSegments(hp.getAttribute('d') ?? '');
        expect(segs.length).toBeGreaterThan(0);
        for (const dev of deviceRects) {
          for (const seg of segs) {
            expect(segmentEntersRectInterior(seg, dev.rect)).toBe(false);
          }
        }
      }

      clickButton(view.container, 'Export SVG');
      expect(exportedBlobs).toHaveLength(1);
      const exportedText = await exportedBlobs[0]!.text();
      expect(exportedText).not.toContain('var(--');
      for (const hp of hitPaths) {
        expect(exportedText).toContain(`d="${hp.getAttribute('d')}"`);
      }

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
