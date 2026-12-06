import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { setLinkField, topoDoc } from '../../domain/topo/edit';
import { topoHardware } from '../../domain/topo/hardware';
import { ruleText } from '../../domain/topo/rule';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { parseYaml, type YamlValue } from '../../domain/topo/yaml';
import { library } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { render, setInputValue, setSelectValue } from '../../test/ui';
import {
  filterKeyOptions,
  formatMapFromValues,
  groupPartitionKeys,
  linkMapKeyGuidance,
  parseMapFromValues,
  supportedLinkKeyVariables,
} from './link-panel-editors';
import { TopoInspector } from './topo-inspector';

function pressChipOrButton(btn: FakeElement): void {
  act(() => {
    btn.dispatch('mousedown', { bubbles: true });
    if (!btn.disabled) btn.dispatch('click', { bubbles: true });
  });
}

function typeAndBlur(input: FakeElement, value: string): void {
  act(() => {
    input.focus();
  });
  setInputValue(input, value);
  act(() => {
    input.blur();
  });
}

describe('LinkPanelEditors pure helpers and SSR rendering', () => {
  const lib = library();

  it('computes partition key variables, filter options, map values, and map key guidance', () => {
    const doc = topoDoc(SAMPLE_TOPOLOGY);
    const groups = doc.device_set_groups as Record<string, YamlValue>;
    expect(groupPartitionKeys(groups, 't0')).toEqual(['su', 'plane']);
    expect(groupPartitionKeys(groups, 'constructor')).toEqual([]);
    expect(supportedLinkKeyVariables(['su', 'plane']).map((c) => c.token)).toEqual([
      '${su}',
      '${plane}',
      '${su.index}',
      '${plane.index}',
    ]);
    expect(filterKeyOptions(['su', 'plane'])).toEqual(['su', 'plane', 'su.index', 'plane.index']);
    expect(parseMapFromValues(' 1, 5 , ')).toEqual(['1', '5']);
    expect(formatMapFromValues(['1', '5'])).toBe('1, 5');

    expect(linkMapKeyGuidance('', '', false)).toBe('Set From key and To key to map partition values.');
    expect(linkMapKeyGuidance('${plane}', '', false)).toBe('Set To key to map partition values.');
    expect(linkMapKeyGuidance('', '${su}', false)).toBe('Set From key to map partition values.');
    expect(linkMapKeyGuidance('${plane}', '${plane}', false)).toBeUndefined();
    expect(linkMapKeyGuidance('${plane}', '', true)).toBe('Map requires From key and To key (To key is not set).');
  });

  it('renders key variable chips, From/To filters editors, Map section, and invalid filter key markers in SSR', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const hw = topoHardware(lib, v);

    for (let index = 0; index < v.links.length; index += 1) {
      const html = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={SAMPLE_TOPOLOGY}
          virtual={v}
          hardware={hw}
          selection={{ kind: 'link', index }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(html).not.toContain('edit in code');
      expect(html).toContain('aria-label="From filters"');
      expect(html).toContain('aria-label="To filters"');
      expect(html).toContain('<h3>Map</h3>');
      expect(html).toContain('>+ Add filter</button>');
      expect(html).toContain('>+ Add mapping</button>');
    }

    const html0 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html0).toContain('aria-label="From key variables"');
    expect(html0).toContain('aria-label="To key variables"');
    expect(html0).toContain('>${su}</button>');
    expect(html0).toContain('>${su.index}</button>');
    expect(html0).toContain('>${plane}</button>');
    expect(html0).toContain('>${plane.index}</button>');

    const html1 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 1 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html1).toContain('aria-label="Link map"');
    expect(html1).toContain('aria-label="Map 1 from"');
    expect(html1).toContain('value="1, 5"');
    expect(html1).toContain('aria-label="Map 1 to"');
    expect(html1).toContain('value="1"');
    expect(html1).toContain('aria-label="Map 4 from"');
    expect(html1).toContain('value="4, 8"');

    const html2 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 2 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html2).toContain('aria-label="To filter 1 key"');
    expect(html2).toContain('aria-label="To filter 1 value"');
    expect(html2).toContain('value="1-3"');
    expect(html2).toMatch(/<option value="plane\.index"[^>]*>plane\.index<\/option>/);

    const withInvalidFilter = setLinkField(SAMPLE_TOPOLOGY, 0, ['from', 'filters', 'bogus'], '1');
    const vBad = parseVirtual(withInvalidFilter);
    const badHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={withInvalidFilter}
        virtual={vBad}
        hardware={topoHardware(lib, vBad)}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(badHtml).toContain('bogus (invalid)');
  });
});

describe('LinkPanelEditors interactive editing', () => {
  const lib = library();

  it('inserts key chips into empty inputs and at caret, updates chips on group switch, edits filters and map, and round-trips YAML byte-identically', async () => {
    const richYaml = `schema: dc-lab/topology@1
name: lossless-roundtrip
dc:
  id: dc-north  # facility code

# Group definitions
device_set_groups:
  server:
    role: server   # compute tier
    count: 64
    partitions:
      - { key: su, count: 4 }
    ports:
      nic: p{1-8}  # 8 NIC ports

  t0:
    role: tor
    count: 32
    partitions:
      - { key: su,    count: 4 }
      - { key: plane, count: 8, per: su }
    ports:
      down: etp{1-16}
      up:   etp{17-32}

  t1:
    role: leaf
    count: 32
    partitions:
      - { key: plane, count: 2 }
    ports:
      down: etp{1-32}

  mgmt:
    role: oob
    count: 2
    ports:
      oob: eth{1-32}

# Link specs
topo:
  - name: server-t0               # server to tor link
    from: { group: server, ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

  - name: t0-t1                   # untouched sibling link
    from: { group: t0, key: "\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

# Mapping kept intact
mapping:
  - group: server
    members:
      - { select: { su: "*" }, set_keys: { su: "\${label.su}" } }
`;

    let currentSrc = richYaml;
    const makeEl = (index: number) => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      return (
        <TopoInspector
          lib={lib}
          source={currentSrc}
          virtual={v}
          hardware={hw}
          selection={{ kind: 'link', index }}
          onSelect={() => {}}
          onSource={(next) => {
            currentSrc = next;
          }}
        />
      );
    };

    const view = await render(makeEl(0));
    const { container } = view;
    const rerenderLink = (index: number) => view.rerender(makeEl(index));

    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSelect = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findZone = (ariaLabel: string) =>
      container.queryAll((el) => el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findBtnIn = (zone: FakeElement, text: string) =>
      zone.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === text)[0]!;
    const findBtnByAria = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === ariaLabel)[0]!;

    const expectUnrelatedLinesByteIdentical = () => {
      expect(currentSrc.slice(0, currentSrc.indexOf('  - name: server-t0'))).toBe(
        richYaml.slice(0, richYaml.indexOf('  - name: server-t0')),
      );
      expect(currentSrc.slice(currentSrc.indexOf('  - name: t0-t1'))).toBe(
        richYaml.slice(richYaml.indexOf('  - name: t0-t1')),
      );
    };

    expect(findInput('from key').value).toBe('');
    const fromChipsZone = findZone('From key variables');
    expect(fromChipsZone.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
      '${su}',
      '${su.index}',
    ]);

    pressChipOrButton(findBtnIn(fromChipsZone, '${su}'));
    rerenderLink(0);
    expect(findInput('from key').value).toBe('${su}');
    expect(currentSrc).toContain('    from: { group: server, ports: nic, key: "${su}" }');
    expect(parseVirtual(currentSrc).problems.filter((p) => p.message.startsWith('server-t0'))).toEqual([]);
    expect(parseVirtual(currentSrc).links[0]!.links).toBe(512);
    expectUnrelatedLinesByteIdentical();

    const toKeyInput = findInput('to key');
    const caretInput = Object.assign(toKeyInput, {
      selectionStart: 6 as number | null,
      selectionEnd: 6 as number | null,
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    });
    act(() => {
      caretInput.focus();
    });
    setInputValue(caretInput, '${su}.');
    caretInput.setSelectionRange(6, 6);

    const toChipsZone = findZone('To key variables');
    expect(toChipsZone.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
      '${su}',
      '${plane}',
      '${su.index}',
      '${plane.index}',
    ]);
    pressChipOrButton(findBtnIn(toChipsZone, '${plane}'));
    rerenderLink(0);
    expect(findInput('to key').value).toBe('${su}.${plane}');
    expect(
      parseVirtual(currentSrc)
        .problems.filter((p) => p.message.startsWith('server-t0'))
        .map((p) => p.message),
    ).toEqual([
      'server-t0: server has no matching t0 instance for su 1, 2, 3, 4',
      'server-t0: t0 has no matching server instance for key "${su}.${plane}" 1.1, 1.2, 1.3, …, 4.8 (32 values)',
    ]);

    typeAndBlur(findInput('to key'), '${su}');
    rerenderLink(0);
    typeAndBlur(findInput('from key'), '');
    rerenderLink(0);
    expect(currentSrc).toBe(richYaml);

    const beforeGroupSwitch = currentSrc;
    setSelectValue(findSelect('from group'), 't1');
    rerenderLink(0);
    expect(
      findZone('From key variables')
        .queryAll((el) => el.tagName === 'BUTTON')
        .map((b) => b.textContent),
    ).toEqual(['${plane}', '${plane.index}']);

    setSelectValue(findSelect('from group'), 'mgmt');
    rerenderLink(0);
    expect(container.queryAll((el) => el.getAttribute('aria-label') === 'From key variables')).toHaveLength(0);

    currentSrc = beforeGroupSwitch;
    rerenderLink(0);

    pressChipOrButton(findBtnIn(findZone('To filters'), '+ Add filter'));
    rerenderLink(0);
    expect(findSelect('To filter 1 key').value).toBe('su');
    expect(findInput('To filter 1 value').value).toBe('1');
    expect(currentSrc).toContain('    to:   { group: t0,     key: "${su}", ports: down, filters: { su: "1" } }');
    expectUnrelatedLinesByteIdentical();

    setSelectValue(findSelect('To filter 1 key'), 'plane.index');
    rerenderLink(0);
    expect(findSelect('To filter 1 key').value).toBe('plane.index');
    typeAndBlur(findInput('To filter 1 value'), '1-15');
    rerenderLink(0);
    expect(findInput('To filter 1 value').value).toBe('1-15');
    expect(currentSrc).toContain('    to:   { group: t0,     key: "${su}", ports: down, filters: { plane.index: "1-15" } }');
    expect(parseVirtual(currentSrc).links[0]!.to.filters).toEqual({ 'plane.index': '1-15' });
    expectUnrelatedLinesByteIdentical();

    typeAndBlur(findInput('To filter 1 value'), '1-3,7');
    rerenderLink(0);
    expect(currentSrc).toContain('filters: { plane.index: "1-3,7" }');
    setSelectValue(findSelect('To filter 1 key'), 'plane');
    rerenderLink(0);
    typeAndBlur(findInput('To filter 1 value'), '2');
    rerenderLink(0);
    expect(currentSrc).toContain('filters: { plane: "2" }');

    pressChipOrButton(findBtnByAria('Remove to filter plane'));
    rerenderLink(0);
    expect(currentSrc).not.toContain('filters:');
    expect(currentSrc).toBe(richYaml);

    rerenderLink(1);
    const mapSection = container.queryAll((el) => el.tagName === 'SECTION' && el.textContent.startsWith('Map'))[0]!;
    pressChipOrButton(findBtnIn(mapSection, '+ Add mapping'));
    rerenderLink(1);
    expect(findInput('Map 1 from').value).toBe('1');
    expect(findInput('Map 1 to').value).toBe('1');

    typeAndBlur(findInput('Map 1 from'), '1, 5');
    rerenderLink(1);
    expect(findInput('Map 1 from').value).toBe('1, 5');
    expect(findInput('Map 1 to').value).toBe('1');
    expect(currentSrc).toContain('    map:\n      - { from: ["1", "5"], to: "1" }\n');

    const parsedDoc = parseYaml(currentSrc) as { topo: { map?: { from: unknown[]; to: unknown }[] }[] };
    expect(parsedDoc.topo[1]!.map).toEqual([{ from: ['1', '5'], to: '1' }]);
    expect(typeof parsedDoc.topo[1]!.map![0]!.from[0]).toBe('string');
    expect(typeof parsedDoc.topo[1]!.map![0]!.from[1]).toBe('string');
    expect(typeof parsedDoc.topo[1]!.map![0]!.to).toBe('string');
    expect(parseVirtual(currentSrc).problems.filter((p) => p.message.startsWith('t0-t1'))).toEqual([]);
    expect(currentSrc.slice(0, currentSrc.indexOf('  - name: t0-t1'))).toBe(
      richYaml.slice(0, richYaml.indexOf('  - name: t0-t1')),
    );
    expect(currentSrc.slice(currentSrc.indexOf('# Mapping kept intact'))).toBe(
      richYaml.slice(richYaml.indexOf('# Mapping kept intact')),
    );

    pressChipOrButton(findBtnByAria('Remove mapping 1'));
    rerenderLink(1);
    expect(currentSrc).not.toContain('    map:');
    expect(currentSrc).toBe(richYaml);
  });

  it('guides the user when From/To Key is unset, unlocks + Add mapping once both keys are set, and warns if cleared while keeping rows removable', async () => {
    let currentSrc = SAMPLE_TOPOLOGY;
    const makeEl = (index: number) => {
      const v = parseVirtual(currentSrc);
      return (
        <TopoInspector
          lib={lib}
          source={currentSrc}
          virtual={v}
          hardware={topoHardware(lib, v)}
          selection={{ kind: 'link', index }}
          onSelect={() => {}}
          onSource={(next) => {
            currentSrc = next;
          }}
        />
      );
    };

    const view = await render(makeEl(2));
    const { container } = view;
    const rerenderLink = (index: number) => view.rerender(makeEl(index));

    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findZone = (ariaLabel: string) =>
      container.queryAll((el) => el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findBtnIn = (zone: FakeElement, text: string) =>
      zone.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === text)[0]!;
    const findBtnByAria = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const getMapSection = () =>
      container.queryAll((el) => el.tagName === 'SECTION' && el.textContent.startsWith('Map'))[0]!;

    expect(findBtnIn(getMapSection(), '+ Add mapping').disabled).toBe(true);
    expect(getMapSection().textContent).toContain('Set To key to map partition values.');

    pressChipOrButton(findBtnIn(findZone('To key variables'), '${plane}'));
    rerenderLink(2);
    const addBtnUnlocked = findBtnIn(getMapSection(), '+ Add mapping');
    expect(addBtnUnlocked.disabled).toBe(false);
    expect(getMapSection().textContent).not.toContain('Set To key to map partition values.');

    pressChipOrButton(addBtnUnlocked);
    rerenderLink(2);
    pressChipOrButton(findBtnIn(getMapSection(), '+ Add mapping'));
    rerenderLink(2);
    typeAndBlur(findInput('Map 1 from'), '1, 2');
    rerenderLink(2);
    typeAndBlur(findInput('Map 1 to'), '1');
    rerenderLink(2);
    typeAndBlur(findInput('Map 2 from'), '3, 4');
    rerenderLink(2);
    typeAndBlur(findInput('Map 2 to'), '2');
    rerenderLink(2);

    const vValid = parseVirtual(currentSrc);
    expect(vValid.problems).toEqual([]);
    const t1t2Valid = vValid.links[2]!;
    expect(t1t2Valid).toMatchObject({ links: 32, pairs: 4, fanIn: 2, fromPorts: 2, toPorts: 6 });
    expect(ruleText(t1t2Valid)).toEqual([
      't1-t2 · 32 links',
      '2 t1 planes → 1 t2 plane (map) · round-robin 4 over 3 x2 · each t1 2 up · each t2 ≤ 6 down',
    ]);

    typeAndBlur(findInput('to key'), '');
    rerenderLink(2);
    expect(findBtnIn(getMapSection(), '+ Add mapping').disabled).toBe(true);
    expect(getMapSection().textContent).toContain('Map requires From key and To key (To key is not set).');
    expect(parseVirtual(currentSrc).problems.map((p) => p.message)).toEqual([
      't1-t2: map requires from.key and to.key (to.key is not set)',
    ]);

    pressChipOrButton(findBtnByAria('Remove mapping 2'));
    rerenderLink(2);
    pressChipOrButton(findBtnByAria('Remove mapping 1'));
    rerenderLink(2);
    expect(parseVirtual(currentSrc).problems).toEqual([]);
    expect(currentSrc).toBe(SAMPLE_TOPOLOGY);
  });
});
