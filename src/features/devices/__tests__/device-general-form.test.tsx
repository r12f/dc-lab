import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_CATALOG_FOR_TESTS } from '../../../domain/__tests__/catalog-fixture';
import type { DeviceDefinition } from '../../../domain/device/types';
import { DeviceGeneralForm, REPEATABLE_TOOLTIP_TEXT } from '../device-general-form';
import {
  INITIAL_INFO_TIP_STATE,
  InfoTip,
  computeInfoTipPosition,
  handleInfoTipKeyDown,
  isAnchorInViewport,
  isInfoTipOpen,
  reduceInfoTipState,
  stopInfoTipClick,
} from '../../../ui/info-tip';

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

describe('DeviceGeneralForm Repeatable checkbox and InfoTip', () => {
  const sampleDevice: DeviceDefinition = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'switch-64x800g-osfp')!;

  it('renders short "Repeatable" label with non-form-control InfoTip trigger unaffected by <fieldset disabled>', () => {
    const html = renderToStaticMarkup(
      <fieldset disabled className="plain">
        <DeviceGeneralForm device={sampleDevice} onChange={() => {}} />
      </fieldset>,
    );

    expect(html).toContain('<span>Repeatable</span>');
    expect(html).toContain('aria-label="About Repeatable"');
    // Must not be a <button>, which HTML <fieldset disabled> would disable on built-in read-only devices.
    expect(html).not.toContain('>ⓘ</button>');
    expect(html).toMatch(/<span[^>]*role="button"[^>]*tabindex="0"[^>]*aria-label="About Repeatable"[^>]*>ⓘ<\/span>/);
    expect(html).not.toContain(REPEATABLE_TOOLTIP_TEXT);
    expect(html).not.toContain('Repeatable —');
    expect(html).not.toContain('role="tooltip"');
  });

  it('shows the tooltip with role="tooltip" and matching aria-describedby on hover and keyboard focus', () => {
    // 1. State machine transitions across mouse hover, keyboard focus, blur, and Escape.
    let s = INITIAL_INFO_TIP_STATE;
    expect(isInfoTipOpen(s)).toBe(false);

    // Mouse hover opens, mouse leave closes.
    s = reduceInfoTipState(s, 'mouseenter');
    expect(isInfoTipOpen(s)).toBe(true);
    s = reduceInfoTipState(s, 'mouseleave');
    expect(isInfoTipOpen(s)).toBe(false);

    // Keyboard focus opens; moving mouse in and out while focused keeps it open until blur or Escape.
    s = reduceInfoTipState(s, 'focus');
    expect(isInfoTipOpen(s)).toBe(true);
    s = reduceInfoTipState(s, 'mouseenter');
    s = reduceInfoTipState(s, 'mouseleave');
    expect(isInfoTipOpen(s)).toBe(true);

    // Escape dismisses while focused; Space/Enter re-opens via keyboard; blur + re-focus opens again.
    const dispatch = (action: Parameters<typeof reduceInfoTipState>[1]) => {
      s = reduceInfoTipState(s, action);
    };
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    handleInfoTipKeyDown({ key: 'Escape', preventDefault, stopPropagation }, dispatch);
    expect(isInfoTipOpen(s)).toBe(false);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    handleInfoTipKeyDown({ key: ' ', preventDefault, stopPropagation }, dispatch);
    expect(isInfoTipOpen(s)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);

    handleInfoTipKeyDown({ key: 'Escape', preventDefault, stopPropagation }, dispatch);
    expect(isInfoTipOpen(s)).toBe(false);
    handleInfoTipKeyDown({ key: 'Enter', preventDefault, stopPropagation }, dispatch);
    expect(isInfoTipOpen(s)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(2);

    s = reduceInfoTipState(s, 'blur');
    expect(isInfoTipOpen(s)).toBe(false);

    // 2. Extract the exact InfoTip element rendered by DeviceGeneralForm and render its open state.
    const tree = DeviceGeneralForm({ device: sampleDevice, onChange: () => {} });
    const infoTips = findElements(tree, (el) => el.type === InfoTip);
    expect(infoTips).toHaveLength(1);
    expect(infoTips[0].props.text).toBe(
      'One placement can stack n copies (drawn as one block, counted n times in the BOM). Not for devices cabled individually (switches).',
    );

    const openHtml = renderToStaticMarkup(
      <InfoTip
        label={String(infoTips[0].props.label)}
        text={String(infoTips[0].props.text)}
        open
      />,
    );
    const describedBy = /aria-describedby="([^"]+)"/.exec(openHtml)?.[1];
    const tooltipId = /<div id="([^"]+)" role="tooltip" class="tooltip"/.exec(openHtml)?.[1];
    expect(describedBy).toBeTruthy();
    expect(tooltipId).toBe(describedBy);
    expect(openHtml).toContain(REPEATABLE_TOOLTIP_TEXT);
  });

  it('toggles repeatable via onChange when the checkbox changes and never toggles when clicking/focusing InfoTip', () => {
    const onChange = vi.fn<(next: DeviceDefinition) => void>();
    const tree = DeviceGeneralForm({ device: sampleDevice, onChange });

    // InfoTip must sit outside <label className="checkbox"> so clicking/focusing ⓘ never activates the checkbox label.
    const labels = findElements(tree, (el) => el.type === 'label' && el.props.className === 'checkbox');
    expect(labels).toHaveLength(1);
    expect(findElements(labels[0], (el) => el.type === InfoTip)).toHaveLength(0);

    const checkboxes = findElements(labels[0], (el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes).toHaveLength(1);
    expect(checkboxes[0].props.checked).toBe(false);

    // Clicking the InfoTip trigger prevents default + stops propagation and never invokes DeviceGeneralForm's onChange.
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    stopInfoTipClick({ preventDefault, stopPropagation });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();

    // Toggling the checkbox calls onChange with `{ repeatable: true }`, then `{ repeatable: false }`.
    (checkboxes[0].props.onChange as (e: unknown) => void)({ target: { checked: true } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ ...sampleDevice, repeatable: true });

    const repeatableTree = DeviceGeneralForm({ device: { ...sampleDevice, repeatable: true }, onChange });
    const checkedInput = findElements(repeatableTree, (el) => el.type === 'input' && el.props.type === 'checkbox')[0];
    expect(checkedInput.props.checked).toBe(true);
    (checkedInput.props.onChange as (e: unknown) => void)({ target: { checked: false } });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ ...sampleDevice, repeatable: false });
  });

  it('omits Repeatable on Sidepod Patch Panel and 0U devices and clears repeatable when Category or Height makes a device non-repeatable', () => {
    const onChange = vi.fn<(next: DeviceDefinition) => void>();
    const repeatablePatch: DeviceDefinition = {
      ...BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.category === 'patch-panel')!,
      id: 'pp-2ru',
      height: { units: 2, system: 'RU' },
      repeatable: true,
    };

    const initialTree = DeviceGeneralForm({ device: repeatablePatch, onChange });
    expect(findElements(initialTree, (el) => el.type === 'input' && el.props.type === 'checkbox')).toHaveLength(1);

    // Changing Category to `sidepod-patch-panel` strips `repeatable`
    const catSelect = findElements(initialTree, (el) => el.props.label === 'Category')[0]!;
    (catSelect.props.onChange as (c: string) => void)('sidepod-patch-panel');
    const afterCategory = onChange.mock.lastCall![0]!;
    expect(afterCategory.category).toBe('sidepod-patch-panel');
    expect('repeatable' in afterCategory).toBe(false);
    expect(renderToStaticMarkup(<DeviceGeneralForm device={afterCategory} onChange={onChange} />)).not.toContain('Repeatable');

    // Setting Height to `0` on `patch-panel` also strips `repeatable` and hides `Repeatable`
    const heightField = findElements(initialTree, (el) => el.props.label === 'Height')[0]!;
    (heightField.props.onChange as (u: number) => void)(0);
    const afterZeroHeight = onChange.mock.lastCall![0]!;
    expect(afterZeroHeight.height).toEqual({ units: 0, system: 'RU' });
    expect('repeatable' in afterZeroHeight).toBe(false);
    expect(renderToStaticMarkup(<DeviceGeneralForm device={afterZeroHeight} onChange={onChange} />)).not.toContain('Repeatable');
  });

  it('clamps tooltip coordinates across right, bottom, and near-top/negative anchors and detects offscreen scroll', () => {
    const viewport = { width: 1280, height: 720 };
    const tipSize = { width: 280, height: 64 };

    // Near right-hand inspector edge with vertical room below: placed below and clamped away from right viewport edge.
    const rightInspectorAnchor = { left: 1180, top: 200, right: 1196, bottom: 216, width: 16, height: 16 };
    const posBelow = computeInfoTipPosition(rightInspectorAnchor, tipSize, viewport);
    expect(posBelow).toEqual({ left: 992, top: 224 });
    expect(posBelow.left + tipSize.width).toBeLessThanOrEqual(viewport.width - 8);

    // Near bottom-right corner: flips cleanly above the trigger.
    const bottomRightAnchor = { left: 1180, top: 680, right: 1196, bottom: 696, width: 16, height: 16 };
    const posAbove = computeInfoTipPosition(bottomRightAnchor, tipSize, viewport);
    expect(posAbove).toEqual({ left: 992, top: 608 });
    expect(posAbove.top).toBeGreaterThanOrEqual(8);

    // Near-top / partially scrolled-above anchor (anchor.bottom + GAP < MARGIN): never returns top < 8.
    const nearTopAnchor = { left: 1180, top: -18, right: 1196, bottom: -2, width: 16, height: 16 };
    const posNearTop = computeInfoTipPosition(nearTopAnchor, tipSize, viewport);
    expect(posNearTop.top).toBeGreaterThanOrEqual(8);
    expect(posNearTop.left).toBeGreaterThanOrEqual(8);
    expect(posNearTop.left + tipSize.width).toBeLessThanOrEqual(viewport.width - 8);

    // Narrow viewport where neither left nor right side has full room also clamps top >= 8.
    const narrowPos = computeInfoTipPosition(
      { left: 100, top: -20, right: 116, bottom: -4, width: 16, height: 16 },
      tipSize,
      { width: 320, height: 720 },
    );
    expect(narrowPos.top).toBe(8);
    expect(narrowPos.left).toBeGreaterThanOrEqual(8);

    // Viewport visibility helper hides the tooltip once the trigger scrolls completely out of view.
    expect(isAnchorInViewport(rightInspectorAnchor, viewport)).toBe(true);
    expect(isAnchorInViewport({ left: 1180, top: -20, right: 1196, bottom: 0 }, viewport)).toBe(false);
    expect(isAnchorInViewport({ left: 1180, top: 720, right: 1196, bottom: 736 }, viewport)).toBe(false);
  });
});
