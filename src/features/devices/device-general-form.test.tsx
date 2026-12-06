import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DeviceDefinition } from '../../domain/device/types';
import { device } from '../../test/builders';
import { findElements } from '../../test/ui';
import {
  INITIAL_INFO_TIP_STATE,
  InfoTip,
  computeInfoTipPosition,
  handleInfoTipKeyDown,
  isAnchorInViewport,
  isInfoTipOpen,
  reduceInfoTipState,
  stopInfoTipClick,
} from '../../ui/info-tip';
import { DeviceGeneralForm, REPEATABLE_TOOLTIP_TEXT } from './device-general-form';

describe('DeviceGeneralForm Repeatable checkbox and InfoTip', () => {
  const sampleDevice: DeviceDefinition = device({ id: 'switch-test', category: 'switch' });

  it('renders short "Repeatable" label with non-form-control InfoTip trigger unaffected by <fieldset disabled>', () => {
    const html = renderToStaticMarkup(
      <fieldset disabled className="plain">
        <DeviceGeneralForm device={sampleDevice} onChange={() => {}} />
      </fieldset>,
    );

    expect(html).toContain('<span>Repeatable</span>');
    expect(html).toContain('aria-label="About Repeatable"');
    expect(html).not.toContain('>ⓘ</button>');
    expect(html).toMatch(/<span[^>]*role="button"[^>]*tabindex="0"[^>]*aria-label="About Repeatable"[^>]*>ⓘ<\/span>/);
    expect(html).not.toContain(REPEATABLE_TOOLTIP_TEXT);
    expect(html).not.toContain('Repeatable —');
    expect(html).not.toContain('role="tooltip"');
  });

  it('shows the tooltip with role="tooltip" and matching aria-describedby on hover and keyboard focus', () => {
    let s = INITIAL_INFO_TIP_STATE;
    expect(isInfoTipOpen(s)).toBe(false);

    s = reduceInfoTipState(s, 'mouseenter');
    expect(isInfoTipOpen(s)).toBe(true);
    s = reduceInfoTipState(s, 'mouseleave');
    expect(isInfoTipOpen(s)).toBe(false);

    s = reduceInfoTipState(s, 'focus');
    expect(isInfoTipOpen(s)).toBe(true);
    s = reduceInfoTipState(s, 'mouseenter');
    s = reduceInfoTipState(s, 'mouseleave');
    expect(isInfoTipOpen(s)).toBe(true);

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

    const tree = DeviceGeneralForm({ device: sampleDevice, onChange: () => {} });
    const infoTips = findElements(tree, (el) => el.type === InfoTip);
    expect(infoTips).toHaveLength(1);
    expect(infoTips[0]!.props.text).toBe(
      'One placement can stack n copies (drawn as one block, counted n times in the BOM). Not for devices cabled individually (switches).',
    );

    const openHtml = renderToStaticMarkup(
      <InfoTip
        label={String(infoTips[0]!.props.label)}
        text={String(infoTips[0]!.props.text)}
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

    const labels = findElements(tree, (el) => el.type === 'label' && el.props.className === 'checkbox');
    expect(labels).toHaveLength(1);
    expect(findElements(labels[0], (el) => el.type === InfoTip)).toHaveLength(0);

    const checkboxes = findElements(labels[0], (el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes).toHaveLength(1);
    expect(checkboxes[0]!.props.checked).toBe(false);

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    stopInfoTipClick({ preventDefault, stopPropagation });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();

    (checkboxes[0]!.props.onChange as (e: unknown) => void)({ target: { checked: true } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ ...sampleDevice, repeatable: true });

    const repeatableTree = DeviceGeneralForm({ device: { ...sampleDevice, repeatable: true }, onChange });
    const checkedInput = findElements(repeatableTree, (el) => el.type === 'input' && el.props.type === 'checkbox')[0]!;
    expect(checkedInput.props.checked).toBe(true);
    (checkedInput.props.onChange as (e: unknown) => void)({ target: { checked: false } });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ ...sampleDevice, repeatable: false });
  });

  it('omits Repeatable on Sidepod Patch Panel and 0U devices and clears repeatable when Category or Height makes a device non-repeatable', () => {
    const onChange = vi.fn<(next: DeviceDefinition) => void>();
    const repeatablePatch: DeviceDefinition = device({
      id: 'pp-2ru',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      repeatable: true,
    });

    const initialTree = DeviceGeneralForm({ device: repeatablePatch, onChange });
    expect(findElements(initialTree, (el) => el.type === 'input' && el.props.type === 'checkbox')).toHaveLength(1);

    const catSelect = findElements(initialTree, (el) => el.props.label === 'Category')[0]!;
    (catSelect.props.onChange as (c: string) => void)('sidepod-patch-panel');
    const afterCategory = onChange.mock.lastCall![0]!;
    expect(afterCategory.category).toBe('sidepod-patch-panel');
    expect('repeatable' in afterCategory).toBe(false);
    expect(renderToStaticMarkup(<DeviceGeneralForm device={afterCategory} onChange={onChange} />)).not.toContain('Repeatable');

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

    const rightInspectorAnchor = { left: 1180, top: 200, right: 1196, bottom: 216, width: 16, height: 16 };
    const posBelow = computeInfoTipPosition(rightInspectorAnchor, tipSize, viewport);
    expect(posBelow).toEqual({ left: 992, top: 224 });
    expect(posBelow.left + tipSize.width).toBeLessThanOrEqual(viewport.width - 8);

    const bottomRightAnchor = { left: 1180, top: 680, right: 1196, bottom: 696, width: 16, height: 16 };
    const posAbove = computeInfoTipPosition(bottomRightAnchor, tipSize, viewport);
    expect(posAbove).toEqual({ left: 992, top: 608 });
    expect(posAbove.top).toBeGreaterThanOrEqual(8);

    const nearTopAnchor = { left: 1180, top: -18, right: 1196, bottom: -2, width: 16, height: 16 };
    const posNearTop = computeInfoTipPosition(nearTopAnchor, tipSize, viewport);
    expect(posNearTop.top).toBeGreaterThanOrEqual(8);
    expect(posNearTop.left).toBeGreaterThanOrEqual(8);
    expect(posNearTop.left + tipSize.width).toBeLessThanOrEqual(viewport.width - 8);

    const narrowPos = computeInfoTipPosition(
      { left: 100, top: -20, right: 116, bottom: -4, width: 16, height: 16 },
      tipSize,
      { width: 320, height: 720 },
    );
    expect(narrowPos.top).toBe(8);
    expect(narrowPos.left).toBeGreaterThanOrEqual(8);

    expect(isAnchorInViewport(rightInspectorAnchor, viewport)).toBe(true);
    expect(isAnchorInViewport({ left: 1180, top: -20, right: 1196, bottom: 0 }, viewport)).toBe(false);
    expect(isAnchorInViewport({ left: 1180, top: 720, right: 1196, bottom: 736 }, viewport)).toBe(false);
  });

  it('enforces min=1 Height on non-0U categories and min=0 on 0U-capable categories', () => {
    const sw = device({ id: 'sw', category: 'switch', height: { units: 1 } });
    const vPdu = device({ id: 'vpdu', category: 'pdu', height: { units: 0 } });

    const swHtml = renderToStaticMarkup(<DeviceGeneralForm device={sw} onChange={() => {}} />);
    expect(swHtml).toMatch(/<span class="field-label">Height<\/span><input type="number"[^>]*min="1"/);

    const pduHtml = renderToStaticMarkup(<DeviceGeneralForm device={vPdu} onChange={() => {}} />);
    expect(pduHtml).toMatch(/<span class="field-label">Height<\/span><input type="number"[^>]*min="0"/);
    expect(pduHtml).not.toContain('Repeatable');

    const dcPdu = device({ id: 'dcpdu', category: 'dc-pdu', height: { units: 0 } });
    expect(renderToStaticMarkup(<DeviceGeneralForm device={dcPdu} onChange={() => {}} />)).not.toContain('Repeatable');
  });
});
