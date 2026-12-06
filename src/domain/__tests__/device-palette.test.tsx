import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { DevicePalette } from '../../features/designer/device-palette';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

let cleanupFn: (() => void) | undefined;

afterEach(() => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    fn();
  }
  restoreFakeDomGlobals();
});

const fixtureDevice = (id: string) => {
  const dev = CATALOG_DEVICE_FIXTURES.find((d) => d.id === id);
  if (!dev) throw new Error(`Missing fixture device ${id}`);
  return dev;
};

function setInputValue(input: FakeElement, next: string): void {
  if (!input.type) input.type = 'text';
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
  input.dispatch('input', { bubbles: true });
}

describe('Rack Designer device palette', () => {
  it('points the user to Devices when a new project has no devices', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const html = renderToStaticMarkup(
      <DevicePalette lib={lib} rack={lib.racks.get('network-42ru-600')} onAdd={() => {}} />,
    );
    expect(html).toContain('Create a device in Devices first.');
    expect(html).not.toContain('No matches.');
    expect(html).not.toContain('for other unit systems hidden');
  });

  it('points the user to Devices when the project only contains room-level facility devices', () => {
    const project = { ...emptyProject(), devices: [fixtureDevice('dc-pdu-floor')] };
    const lib = new Library(SHIPPED_CATALOG, project);
    const html = renderToStaticMarkup(
      <DevicePalette lib={lib} rack={lib.racks.get('network-42ru-600')} onAdd={() => {}} />,
    );
    expect(html).toContain('Create a device in Devices first.');
    expect(html).not.toContain('No matches.');
    expect(html).not.toContain('for other unit systems hidden');
  });

  it('explains unit-system hiding without claiming no devices exist when all rack devices use another unit system', () => {
    const project = { ...emptyProject(), devices: [fixtureDevice('switch-64x800g-osfp')] };
    const lib = new Library(SHIPPED_CATALOG, project);
    const html = renderToStaticMarkup(
      <DevicePalette lib={lib} rack={lib.racks.get('orv3-44ou')} onAdd={() => {}} />,
    );
    expect(html).toContain('1 device(s) for other unit systems hidden (OU rack).');
    expect(html).not.toContain('Create a device in Devices first.');
    expect(html).not.toContain('No matches.');
  });

  it('shows No matches. when filtering hides every compatible device and restores items when cleared', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const project = { ...emptyProject(), devices: [fixtureDevice('switch-64x800g-osfp')] };
    const lib = new Library(SHIPPED_CATALOG, project);
    const root = createRoot(container as unknown as Element);
    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
    };

    act(() => {
      root.render(<DevicePalette lib={lib} rack={lib.racks.get('network-42ru-600')} onAdd={() => {}} />);
    });

    const list = container.querySelector('.palette-list') as FakeElement | null;
    const input = container.querySelector('input') as FakeElement | null;
    expect(list?.textContent).toContain('64x800G OSFP Switch');
    expect(list?.textContent).not.toContain('No matches.');

    act(() => {
      setInputValue(input!, 'nonexistent-filter-query');
    });
    expect(list?.textContent).toContain('No matches.');
    expect(list?.textContent).not.toContain('Create a device in Devices first.');

    act(() => {
      setInputValue(input!, '');
    });
    expect(list?.textContent).toContain('64x800G OSFP Switch');
    expect(list?.textContent).not.toContain('No matches.');
  });
});
