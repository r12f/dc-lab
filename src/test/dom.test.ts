import { afterEach, describe, expect, it } from 'vitest';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './dom';

afterEach(() => {
  restoreFakeDomGlobals();
});

describe('fake DOM kit', () => {
  it('installs browser globals, supports storage and selectors, and restores globals cleanly', () => {
    const g = globalThis as Record<string, unknown>;
    expect(g.document).toBeUndefined();

    const { doc, container, restore } = installFakeDom();
    expect(g.document).toBe(doc);
    expect(g.IS_REACT_ACT_ENVIRONMENT).toBe(true);

    localStorage.setItem('k', 'v');
    expect(localStorage.getItem('k')).toBe('v');
    localStorage.removeItem('k');
    expect(localStorage.getItem('k')).toBeNull();

    const section = doc.createElement('section');
    section.className = 'sidebar-head primary';
    const btn = doc.createElement('button');
    btn.classList.add('action', 'active');
    btn.setAttribute('aria-label', 'Expand all');
    btn.textContent = '+ New';
    section.appendChild(btn);
    container.appendChild(section);

    expect(container.querySelector('.sidebar-head button')).toBe(btn);
    expect(container.querySelector('button.active[aria-label="Expand all"]')).toBe(btn);
    expect(btn.closest('section.sidebar-head')).toBe(section);
    expect(section.contains(btn)).toBe(true);

    btn.style.setProperty('--accent', '#0055ff');
    expect(btn.style.getPropertyValue('--accent')).toBe('#0055ff');
    expect(btn.style.removeProperty('--accent')).toBe('#0055ff');
    expect(btn.style.getPropertyValue('--accent')).toBe('');

    restore();
    expect(g.document).toBeUndefined();
    expect(g.localStorage).toBeUndefined();
  });

  it('synchronizes select/option values and suppresses dispatch on disabled elements', () => {
    const { doc, container } = installFakeDom();
    const select = doc.createElement('select');
    const optA = doc.createElement('option');
    optA.setAttribute('value', 'a');
    optA.textContent = 'Alpha';
    const optB = doc.createElement('option');
    optB.setAttribute('value', 'b');
    optB.textContent = 'Beta';
    select.appendChild(optA);
    select.appendChild(optB);
    container.appendChild(select);

    expect(select.value).toBe('a');
    select.value = 'b';
    expect(select.value).toBe('b');
    expect(optB.selected).toBe(true);
    expect(optA.selected).toBe(false);

    const optNoVal = doc.createElement('option');
    optNoVal.textContent = 'Gamma';
    expect(optNoVal.value).toBe('Gamma');

    const input = doc.createElement('input');
    input.setAttribute('checked', '');
    expect(input.checked).toBe(true);
    input.removeAttribute('checked');
    expect(input.checked).toBe(false);
    input.setSelectionRange(2, 5);
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(5);
    input.value = 'abcdef';
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);

    const textarea = doc.createElement('textarea');
    textarea.value = 'hello world';
    textarea.setSelectionRange(5, 5);
    textarea.value = 'hello world';
    expect(textarea.selectionStart).toBe(5);
    expect(textarea.selectionEnd).toBe(5);
    textarea.value = 'hello world!';
    expect(textarea.selectionStart).toBe(12);
    expect(textarea.selectionEnd).toBe(12);

    let clicks = 0;
    const btn = doc.createElement('button');
    btn.addEventListener('click', () => {
      clicks += 1;
    });
    container.appendChild(btn);
    btn.click();
    expect(clicks).toBe(1);

    btn.disabled = true;
    btn.click();
    expect(clicks).toBe(1);
  });

  it('computes SVG getScreenCTM with viewBox, zoom, and ancestor transforms and routes pointer capture', () => {
    const { doc, container } = installFakeDom();
    const zoom = doc.createElement('div');
    zoom.className = 'canvas-zoom';
    zoom.style.zoom = '2';
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '10 20 200 100');
    svg.setAttribute('width', '400');
    const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('transform', 'translate(30, 40)');
    svg.appendChild(g);
    zoom.appendChild(svg);
    container.appendChild(zoom);

    const ctm = g.getScreenCTM()!;
    expect(ctm).not.toBeNull();
    expect(ctm.a).toBe(4);
    expect(ctm.d).toBe(4);
    expect(ctm.e).toBe(80);
    expect(ctm.f).toBe(80);

    const seen: string[] = [];
    const target = doc.createElement('div');
    const other = doc.createElement('div');
    container.appendChild(target);
    container.appendChild(other);
    target.addEventListener('pointerdown', (e) => {
      seen.push(`down:${e.clientX}`);
      (e.target as FakeElement).setPointerCapture(e.pointerId);
    });
    target.addEventListener('pointermove', (e) => seen.push(`move:${e.clientX}`));
    target.addEventListener('pointerup', (e) => seen.push(`up:${e.clientX}`));
    target.addEventListener('dblclick', () => seen.push('dblclick'));

    const res = doc.browserPointerClickSequence(target, {
      clickCount: 2,
      fromX: 10,
      moves: [{ x: 25, y: 10, uncapturedHitTarget: other }],
      upHitTarget: other,
    });
    expect(res.upTarget).toBe(target);
    expect(res.clickTarget).toBe(target);
    expect(seen).toEqual(['down:10', 'move:25', 'up:25', 'dblclick']);
    expect(target.hasPointerCapture(1)).toBe(false);
  });

  it('supports SVG cloning, removal, viewBox parsing, XMLSerializer, and getComputedStyle', () => {
    const { doc } = installFakeDom();
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '-10 -20 200 100');
    const keep = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    keep.setAttribute('fill', 'var(--canvas-ink)');
    const skip = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    skip.setAttribute('data-export', 'skip');
    svg.appendChild(keep);
    svg.appendChild(skip);

    expect(svg.viewBox.baseVal).toEqual({ x: -10, y: -20, width: 200, height: 100 });
    const clone = svg.cloneNode(true);
    clone.querySelectorAll('[data-export="skip"]').forEach((n) => n.remove());
    const xml = new XMLSerializer().serializeToString(clone as unknown as Node);
    expect(xml).toContain('fill="var(--canvas-ink)"');
    expect(xml).not.toContain('data-export="skip"');
    expect(getComputedStyle(svg as unknown as Element).getPropertyValue('--canvas-ink')).toBe('#111827');
  });

  it('tracks isConnected, dispatches focusout on focus change, returns window dispatch events, and supports webkitdirectory file inputs', () => {
    const { doc, container } = installFakeDom();
    const first = doc.createElement('input');
    const second = doc.createElement('input');
    expect(first.isConnected).toBe(false);
    container.appendChild(first);
    container.appendChild(second);
    expect(first.isConnected).toBe(true);

    const events: string[] = [];
    first.addEventListener('focusout', () => events.push('first:focusout'));
    second.addEventListener('focusin', () => events.push('second:focusin'));
    first.focus();
    second.focus();
    expect(events).toEqual(['first:focusout', 'second:focusin']);

    window.addEventListener('beforeunload', (ev: Event) => {
      ev.preventDefault();
      (ev as unknown as { returnValue?: string }).returnValue = '';
    });
    const unloadEv = doc.defaultView.dispatch('beforeunload');
    expect(unloadEv.defaultPrevented).toBe(true);
    expect(unloadEv.returnValue).toBe('');

    const fileInput = doc.createElement('input');
    fileInput.setAttribute('webkitdirectory', '');
    expect(fileInput.webkitdirectory).toBe(true);
    let clickedInput: FakeElement | undefined;
    doc.onInputClick = (el) => {
      clickedInput = el;
    };
    fileInput.click();
    expect(clickedInput).toBe(fileInput);
  });
});
