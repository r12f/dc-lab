import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { computeRackMetrics } from '../../domain/design/metrics';
import { newSideElement } from '../../domain/rack/side-elements';
import { newRack, normalizeRack } from '../../domain/rack/types';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { FootprintDrawing } from './footprint-drawing';
import { RackInspector } from './rack-inspector';

function findNumberFieldByLabel(node: ReactNode, label: string): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findNumberFieldByLabel(c, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props.label === label && typeof el.props.onChange === 'function') return el;
  if (typeof el.type === 'function') {
    if (typeof el.props.label === 'string' && typeof el.props.onChange === 'function') return undefined;
    return findNumberFieldByLabel((el.type as (props: Record<string, unknown>) => ReactNode)(el.props), label);
  }
  if (el.props.children !== undefined && el.props.children !== null) {
    return findNumberFieldByLabel(el.props.children as ReactNode, label);
  }
  return undefined;
}

describe('RackInspector and normalizeRack dimension and weight bounds', () => {
  it('preserves valid racks including 0-rated enclosures and enforces positive dimension floors and non-negative weight/power floors', () => {
    const validZeroRated = rackFrame({
      id: 'zero-rated',
      units: 42,
      emptyWeightKg: 0,
      maxLoadKg: 0,
      maxPowerW: 0,
    });
    expect(normalizeRack(validZeroRated)).toBe(validZeroRated);

    const base = newRack('custom-rack');
    let latest = base;
    const lib = library({ racks: [base] });
    const renderTree = () =>
      RackInspector({
        lib,
        variants: {
          save: () => {},
          add: () => '',
          duplicate: () => '',
          del: () => {},
          canDelete: () => false,
          isReadOnly: () => false,
        },
        rack: latest,
        readOnly: false,
        onChange: (next) => {
          latest = next;
        },
        onDuplicate: () => {},
        onSelectElement: () => {},
      });

    for (const label of ['Units', 'Width mm', 'Depth mm', 'Height mm']) {
      const field = findNumberFieldByLabel(renderTree(), label)!;
      expect(field, label).toBeDefined();
      expect(field.props.min, label).toBe(1);
      (field.props.onChange as (v: number) => void)(-100);
    }
    expect(latest.units).toBe(1);
    expect(latest.widthMm).toBe(1);
    expect(latest.depthMm).toBe(1);
    expect(latest.heightMm).toBe(1);

    for (const label of ['Empty kg', 'Max load kg', 'Max power W']) {
      const field = findNumberFieldByLabel(renderTree(), label)!;
      expect(field, label).toBeDefined();
      expect(field.props.min, label).toBe(0);
      (field.props.onChange as (v: number) => void)(-200);
    }
    expect(latest.emptyWeightKg).toBe(0);
    expect(latest.maxLoadKg).toBe(0);
    expect(latest.maxPowerW).toBe(0);

    const projectStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    projectStore.getState().upsert('racks', {
      ...base,
      units: -10,
      widthMm: -100,
      depthMm: 0,
      heightMm: -50,
      emptyWeightKg: -200,
      maxLoadKg: -500,
      maxPowerW: -1000,
      sideElements: [
        {
          ...newSideElement('sp-l', 'sidepod', 'left', { depthMm: 1200, units: 42 }),
          widthMm: -80,
          depthMm: -20,
          slots: [
            { position: -3, units: 0.4 },
            { position: Number.NaN, units: 2.6 },
          ],
          weightKg: -40,
        },
      ],
    });
    const stored = projectStore.getState().project.racks[0]!;
    expect(stored).toMatchObject({
      units: 1,
      widthMm: 1,
      depthMm: 1,
      heightMm: 1,
      emptyWeightKg: 0,
      maxLoadKg: 0,
      maxPowerW: 0,
    });
    expect(stored.sideElements[0]).toMatchObject({
      widthMm: 1,
      depthMm: 1,
      slots: [
        { position: 1, units: 1 },
        { position: 1, units: 3 },
      ],
      weightKg: 0,
    });

    projectStore.getState().update('racks', stored.id, (r) => ({ ...r, widthMm: -25, emptyWeightKg: -10 }));
    expect(projectStore.getState().project.racks[0]).toMatchObject({ widthMm: 1, emptyWeightKg: 0 });

    const footHtml = renderToStaticMarkup(<FootprintDrawing rack={stored} />);
    for (const m of footHtml.matchAll(/<rect\b([^>]*)\/>/g)) {
      const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(m[1]!)?.[1] ?? 0);
      const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(m[1]!)?.[1] ?? 0);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
    }

    const storedLib = library(projectStore.getState().project);
    expect(computeRackMetrics(storedLib, rackDesign({ id: 'd-w', templateId: stored.id })).totalWeightKg).toBe(0);
  });
});
