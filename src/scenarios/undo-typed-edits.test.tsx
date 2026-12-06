import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { device, project, rackFrame } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { clickButton, renderModule, setInputValue, setSelectValue, typeText } from '../test/ui';

function findVisibleFieldInput(container: FakeElement, label: string, index = 0): FakeElement {
  const matches = container.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      el.closest('[hidden]') === null &&
      el.queryAll((s) => s.className === 'field-label' && s.textContent.trim() === label).length > 0,
  );
  const lbl = matches[index];
  if (!lbl) throw new Error(`Field label "${label}" [${index}] not found`);
  const inp = lbl.queryAll((el) => el.tagName === 'INPUT')[0];
  if (!inp) throw new Error(`Input under "${label}" not found`);
  return inp;
}

function findVisibleUndoButton(container: FakeElement): FakeElement {
  const btn = container.queryAll(
    (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Undo' && el.closest('[hidden]') === null,
  )[0];
  if (!btn) throw new Error('Visible Undo button not found');
  return btn;
}

describe('Undo coalesces typed inspector edits into one undo step per field edit', () => {
  it('reverts Typical W from 450 straight back to 300 in one Undo (and redoes in one Redo), plus coalesces Name and 40-char edits', async () => {
    const sw = device({
      id: 'sw-1',
      name: 'New switch',
      power: { typicalW: 300, maxW: 500 },
    });
    const view = await renderModule(
      async () => {
        const { App } = await import('../app/app');
        return <App />;
      },
      {
        project: project({ devices: [sw] }),
        tab: 'devices',
        selected: { devices: sw.id },
      },
    );
    const { container, doc, getState } = view;
    const pressKey = (key: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}, target?: FakeElement) => {
      act(() => {
        (target ?? doc.activeElement ?? doc.body).dispatch('keydown', { key, ...mods });
      });
    };

    const typInput = findVisibleFieldInput(container, 'Typical W');
    expect(typInput.value).toBe('300');
    expect(getState().past).toHaveLength(0);

    act(() => {
      typInput.focus();
    });
    setInputValue(typInput, '4');
    expect(getState().project.devices[0]!.power.typicalW).toBe(4);
    setInputValue(typInput, '45');
    expect(getState().project.devices[0]!.power.typicalW).toBe(45);
    setInputValue(typInput, '450');
    expect(getState().project.devices[0]!.power.typicalW).toBe(450);
    act(() => {
      typInput.blur();
    });

    expect(getState().past).toHaveLength(1);
    expect(getState().past[0]!.devices[0]!.power.typicalW).toBe(300);

    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.power.typicalW).toBe(300);
    expect(findVisibleFieldInput(container, 'Typical W').value).toBe('300');
    expect(getState().past).toHaveLength(0);

    pressKey('Z', { ctrlKey: true, shiftKey: true });
    expect(getState().project.devices[0]!.power.typicalW).toBe(450);
    expect(findVisibleFieldInput(container, 'Typical W').value).toBe('450');
    expect(getState().past).toHaveLength(1);

    act(() => {
      findVisibleUndoButton(container).dispatch('click');
    });
    expect(getState().project.devices[0]!.power.typicalW).toBe(300);

    const maxInput = findVisibleFieldInput(container, 'Max W');
    act(() => {
      typInput.focus();
    });
    typeText(typInput, '450');
    act(() => {
      maxInput.focus();
    });
    typeText(maxInput, '650');
    act(() => {
      maxInput.blur();
    });
    expect(getState().past).toHaveLength(2);
    expect(getState().project.devices[0]!.power).toEqual({ typicalW: 450, maxW: 650 });

    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.power).toEqual({ typicalW: 450, maxW: 500 });
    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.power).toEqual({ typicalW: 300, maxW: 500 });

    const nameInput = findVisibleFieldInput(container, 'Name');
    act(() => {
      nameInput.focus();
    });
    typeText(nameInput, 'Acme Leaf');
    act(() => {
      nameInput.blur();
    });
    expect(getState().project.devices[0]!.name).toBe('Acme Leaf');
    expect(getState().past).toHaveLength(1);

    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.name).toBe('New switch');

    const baselinePast = getState().past.length;
    const baselineProject = getState().project;
    act(() => {
      typInput.focus();
    });
    typeText(typInput, '450');
    typeText(typInput, '300');
    act(() => {
      typInput.blur();
    });
    expect(getState().past).toHaveLength(baselinePast);
    expect(getState().project).toBe(baselineProject);

    act(() => {
      typInput.focus();
    });
    typeText(typInput, '450');
    pressKey('Enter', {}, typInput);
    typeText(typInput, '600');
    act(() => {
      typInput.blur();
    });
    expect(getState().past).toHaveLength(baselinePast + 2);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.power.typicalW).toBe(450);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.power.typicalW).toBe(300);

    const catLabel = container.queryAll(
      (el) =>
        el.tagName === 'LABEL' &&
        el.closest('[hidden]') === null &&
        el.queryAll((s) => s.className === 'field-label' && s.textContent.trim() === 'Category').length > 0,
    )[0]!;
    const catSelect = catLabel.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const pastBeforeSelect = getState().past.length;
    const origCategory = getState().project.devices[0]!.category;
    act(() => {
      catSelect.focus();
    });
    setSelectValue(catSelect, 'server');
    setSelectValue(catSelect, 'router');
    act(() => {
      catSelect.blur();
    });
    expect(getState().past).toHaveLength(pastBeforeSelect + 2);
    expect(getState().project.devices[0]!.category).toBe('router');
    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.category).toBe('server');
    pressKey('z', { ctrlKey: true });
    expect(getState().project.devices[0]!.category).toBe(origCategory);
  });

  it('coalesces a 40-character edit exceeding the undo history cap into one undo entry', async () => {
    const sw = device({ id: 'sw-1', name: 'New switch' });
    const view = await renderModule(
      async () => {
        const { App } = await import('../app/app');
        return <App />;
      },
      {
        project: project({ devices: [sw] }),
        tab: 'devices',
        selected: { devices: sw.id },
      },
    );
    const { container, doc, getState } = view;
    const nameInput = findVisibleFieldInput(container, 'Name');
    act(() => {
      nameInput.focus();
    });
    const longName = 'Acme-64x800G-OSFP-Leaf-Switch-Rev2-Front';
    expect(longName).toHaveLength(40);
    typeText(nameInput, longName);
    act(() => {
      nameInput.blur();
    });
    expect(getState().project.devices[0]!.name).toBe(longName);
    expect(getState().past).toHaveLength(1);
    act(() => {
      (doc.activeElement ?? doc.body).dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(getState().project.devices[0]!.name).toBe('New switch');
  }, 15_000);

  it('coalesces typed edits across DC Layout Name, Project Name, Topo YAML, and blur-clamped NumberField', async () => {
    const customRack = rackFrame({ id: 'custom-rack', name: 'Custom Rack', widthMm: 600 });
    const view = await renderModule(
      async () => {
        const { App } = await import('../app/app');
        return <App />;
      },
      {
        project: project({ name: 'Untitled project', racks: [customRack] }),
        tab: 'layout',
      },
    );
    const { container, doc, getState } = view;
    const pressKey = (key: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
      act(() => {
        (doc.activeElement ?? doc.body).dispatch('keydown', { key, ...mods });
      });
    };

    const projInput = container.queryAll((el) => el.classList.contains('project-name'))[0]!;
    act(() => {
      projInput.focus();
    });
    typeText(projInput, 'Hall Alpha');
    act(() => {
      projInput.blur();
    });
    expect(getState().project.name).toBe('Hall Alpha');
    expect(getState().past).toHaveLength(1);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.name).toBe('Untitled project');

    clickButton(
      container,
      (el) => el.closest('[hidden]') === null && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
      '+ New layout',
    );
    const origLayoutName = getState().project.layouts[0]!.name;
    const pastAfterCreate = getState().past.length;
    const layoutNameInput = findVisibleFieldInput(container, 'Name');
    act(() => {
      layoutNameInput.focus();
    });
    typeText(layoutNameInput, 'Hall A');
    act(() => {
      layoutNameInput.blur();
    });
    expect(getState().project.layouts[0]!.name).toBe('Hall A');
    expect(getState().past).toHaveLength(pastAfterCreate + 1);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.layouts[0]!.name).toBe(origLayoutName);

    clickButton(container, (el) => el.closest('[hidden]') === null && el.textContent.trim() === 'Racks', 'Racks tab');
    act(() => {
      getState().select('racks', customRack.id);
    });
    const pastBeforeRack = getState().past.length;
    const widthInput = findVisibleFieldInput(container, 'Width mm');
    expect(widthInput.value).toBe('600');
    act(() => {
      widthInput.focus();
    });
    setInputValue(widthInput, '50');
    setInputValue(widthInput, '');
    act(() => {
      widthInput.blur();
    });
    expect(getState().past).toHaveLength(pastBeforeRack + 1);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.racks[0]!.widthMm).toBe(600);

    clickButton(
      container,
      (el) => el.closest('[hidden]') === null && el.textContent.trim() === 'Topo Builder',
      'Topo Builder tab',
    );
    clickButton(
      container,
      (el) => el.closest('[hidden]') === null && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
      '+ New topology',
    );
    const origYaml = getState().project.topologies[0]!.source;
    const pastBeforeYaml = getState().past.length;
    const yamlArea = container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;

    expect(origYaml).toContain('name: New topology');
    act(() => {
      yamlArea.focus();
    });
    for (const suffix of [' ', ' X', ' X1']) {
      setInputValue(yamlArea, origYaml.replace('name: New topology', `name: New topology${suffix}`));
    }
    act(() => {
      yamlArea.blur();
    });
    const renamedYaml = origYaml.replace('name: New topology', 'name: New topology X1');
    expect(getState().project.topologies[0]!.source).toBe(renamedYaml);
    expect(getState().past).toHaveLength(pastBeforeYaml + 1);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.topologies[0]!.source).toBe(origYaml);
    pressKey('Z', { ctrlKey: true, shiftKey: true });
    expect(getState().project.topologies[0]!.source).toBe(renamedYaml);
    act(() => {
      findVisibleUndoButton(container).dispatch('click');
    });
    expect(getState().project.topologies[0]!.source).toBe(origYaml);

    expect(origYaml).toContain('count: 64');
    act(() => {
      yamlArea.focus();
    });
    for (const digits of ['1', '12', '128']) {
      setInputValue(yamlArea, origYaml.replace('count: 64', `count: ${digits}`));
    }
    act(() => {
      yamlArea.blur();
    });
    const resizedYaml = origYaml.replace('count: 64', 'count: 128');
    expect(getState().project.topologies[0]!.source).toBe(resizedYaml);
    expect(getState().past).toHaveLength(pastBeforeYaml + 1);
    pressKey('z', { ctrlKey: true });
    expect(getState().project.topologies[0]!.source).toBe(origYaml);
  });
});
