import { beforeAll, describe, expect, it } from 'vitest';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import type { LoadedProjectFolder } from '../project/folder';
import { parseVirtual } from '../topo/virtual';
import { parseYamlData, stringifyYamlData, YamlDataError } from '../yaml';
import { SHIPPED_CATALOG } from './catalog-fixture';
import {
  EXAMPLE_FILES_BY_REL_PATH,
  loadExampleFolder,
  RAIL_EXAMPLE_FOLDER,
} from './example-project';

const TRICKY_SCALAR_STRINGS: readonly string[] = [
  // YAML 1.1 / 1.2 booleans and nulls
  'yes',
  'Yes',
  'YES',
  'no',
  'No',
  'NO',
  'on',
  'On',
  'ON',
  'off',
  'Off',
  'OFF',
  'y',
  'Y',
  'n',
  'N',
  'true',
  'True',
  'TRUE',
  'false',
  'False',
  'FALSE',
  'null',
  'Null',
  'NULL',
  '~',
  // Numbers and number-like strings
  '0',
  '-0',
  '42',
  '-17',
  '+5',
  '0800',
  '00',
  '1e3',
  '1E-5',
  '1.10',
  '1.0',
  '1.',
  '.5',
  '-.5',
  '+.5',
  '0x10',
  '0o77',
  '0b101',
  '1_000',
  '12:30',
  '2026-12-05',
  '.inf',
  '+.inf',
  '-.inf',
  '.Inf',
  '.nan',
  '.NaN',
  // Empty and whitespace
  '',
  ' ',
  '  ',
  ' leading',
  'trailing ',
  ' both ',
  '\t',
  'a\tb',
  // Inline syntax hazards
  'a: b',
  'key:',
  ':leading',
  'a # comment',
  '#leading',
  'a#no-space',
  'a:no-space',
  'a, b',
  '[1, 2]',
  '{ a: 1 }',
  "don't",
  'say "hi"',
  'back\\slash',
  'trailing\\',
  // Every leading indicator character (- ? : , [ ] { } # & * ! | > ' " % @ `) and doc markers
  '-',
  '-dash',
  '---',
  '...',
  '?',
  '?query',
  ':',
  ',',
  ',comma',
  '[',
  ']',
  '{',
  '}',
  '#',
  '&',
  '&anchor',
  '*',
  '*alias',
  '!',
  '!tag',
  '|',
  '|pipe',
  '>',
  '>fold',
  "'",
  "'quoted'",
  '"',
  '"quoted"',
  '%',
  '%YAML 1.2',
  '@',
  '@scope',
  '`',
  '`backtick`',
  // Multi-line strings and control / Unicode characters
  'line1\nline2',
  'line1\nline2\n',
  'line1\nline2\n\n',
  '\n',
  '\n\n',
  '  leading-indent\nnext-line',
  'para1\n\npara2\n',
  'crlf\r\nline2',
  'cr\ronly',
  'nul\x00byte',
  'bell\x07esc\x1bdel\x7f',
  'nel\u0085ls\u2028ps\u2029bom\ufeff',
  'unicode 🚀 — × ⟳\nsecond line',
  // Object.prototype property names
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
];

function assertExactRoundTrip(value: unknown): string {
  const yaml = stringifyYamlData(value);
  expect(yaml.endsWith('\n')).toBe(true);
  const parsed = parseYamlData(yaml);
  expect(parsed).toEqual(value);
  expect(stringifyYamlData(parsed)).toBe(yaml);
  return yaml;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

describe('YAML data reader and writer', () => {
  let loadedExample: LoadedProjectFolder;
  let generatedLayout: DcLayout;

  beforeAll(async () => {
    loadedExample = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    const { project } = loadedExample;
    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const topo = project.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project.rackDesigns,
      existingLayouts: project.layouts,
      layoutName: virtual.name || topo.id,
    });
    generatedLayout = commit.layout;
  }, 30_000);

  it('round-trips tricky scalars as values, in flow collections, and as mapping keys', () => {
    for (const s of TRICKY_SCALAR_STRINGS) {
      assertExactRoundTrip(s);
      assertExactRoundTrip([s]);
      assertExactRoundTrip({ value: s });
    }

    const byKey: Record<string, unknown> = {};
    for (const s of TRICKY_SCALAR_STRINGS) {
      byKey[s] = s;
    }
    Object.defineProperty(byKey, '__proto__', {
      value: '__proto__',
      writable: true,
      enumerable: true,
      configurable: true,
    });

    const composite = {
      scalars: [...TRICKY_SCALAR_STRINGS],
      byKey,
      numbers: [
        0,
        -0,
        1,
        -1,
        42,
        -999_999,
        0.5,
        1.1,
        0.1 + 0.2,
        1e21,
        1e-7,
        Number.MAX_SAFE_INTEGER,
        Number.MIN_SAFE_INTEGER,
        Number.MAX_VALUE,
        Number.MIN_VALUE,
      ],
      booleans: [true, false],
      nil: null,
      emptyMap: {},
      emptyList: [],
      nestedEmpties: [{}, [], { a: {}, b: [] }],
    };

    const yaml = assertExactRoundTrip(composite);
    const reparsed = parseYamlData(yaml) as { numbers: number[]; byKey: Record<string, unknown> };
    expect(Object.is(reparsed.numbers[0], 0)).toBe(true);
    expect(Object.is(reparsed.numbers[1], -0)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(reparsed.byKey, '__proto__')?.value).toBe('__proto__');
  });

  it('follows writer formatting rules: key order, 2-space indent, <=120-char flow collections, empty {}/[], and | block literals', () => {
    // Empty collections
    expect(stringifyYamlData({})).toBe('{}\n');
    expect(stringifyYamlData([])).toBe('[]\n');

    // Compact scalar mapping & sequence on one line in flow style, preserving insertion key order
    const rack = { id: 'r1', designId: 'gpu', rowId: 'row-1', tile: 3 };
    expect(stringifyYamlData(rack)).toBe('{ id: r1, designId: gpu, rowId: row-1, tile: 3 }\n');
    expect(stringifyYamlData({ z: 1, a: 2, m: 3 })).toBe('{ z: 1, a: 2, m: 3 }\n');
    expect(stringifyYamlData(['r1', 'r2', 'r3'])).toBe('[r1, r2, r3]\n');

    // All-scalar mapping exceeding 120 chars wraps to 2-space indented block mapping
    const wideMap = {
      id: 'optic-long-identifier-001',
      name: 'Pluggable Optical Transceiver Module With Extended Reach Description',
      formFactor: 'OSFP',
      reachM: 2000,
    };
    const wideYaml = assertExactRoundTrip({ items: [wideMap, rack], empty: {}, list: [] });
    expect(wideYaml).toBe(
      [
        'items:',
        '  - id: optic-long-identifier-001',
        '    name: Pluggable Optical Transceiver Module With Extended Reach Description',
        '    formFactor: OSFP',
        '    reachM: 2000',
        '  - { id: r1, designId: gpu, rowId: row-1, tile: 3 }',
        'empty: {}',
        'list: []',
        '',
      ].join('\n'),
    );

    // All-scalar sequence exceeding 120 chars wraps to 2-space indented block sequence
    const longSeq = Array.from({ length: 20 }, (_, i) => `aisle-${i + 1}`);
    const longSeqYaml = assertExactRoundTrip({ sequence: longSeq });
    expect(longSeqYaml.startsWith('sequence:\n  - aisle-1\n  - aisle-2\n')).toBe(true);

    // Multi-line printable strings emit block literals (|, |-, |+)
    const doc = {
      clipped: 'alpha\nbeta\n',
      stripped: 'alpha\nbeta',
      kept: 'alpha\nbeta\n\n',
      indentedFirst: '  indented\nnext\n',
    };
    const docYaml = assertExactRoundTrip(doc);
    expect(docYaml).toContain('clipped: |\n  alpha\n  beta\n');
    expect(docYaml).toContain('stripped: |-\n  alpha\n  beta\n');
    expect(docYaml).toContain('kept: |+\n  alpha\n  beta\n\n');
    expect(docYaml).toContain('indentedFirst: |2\n    indented\n  next\n');
  });

  it('parses comments, CRLF, single/double quotes, folded > scalars, hex/octal ints, and multi-line flow', () => {
    const handWritten = [
      '--- # document start',
      '# leading comment',
      'plain: hello world # trailing comment',
      "single: 'it''s fine: # not comment'",
      'double: "tab\\tnewline\\nhex\\x41uni\\u0042astral\\U0001F680slash\\\\"',
      'hexInt: 0x1a',
      'octInt: 0o17',
      'folded: >-',
      '  first line',
      '  second line',
      '',
      '  second paragraph',
      'flow: {',
      '  a: [1, 2,], # comment inside flow',
      '  "yes": true,',
      '}',
      'indentless:',
      '- item1',
      '- item2',
      '...',
    ].join('\r\n');

    expect(parseYamlData(handWritten)).toEqual({
      plain: 'hello world',
      single: "it's fine: # not comment",
      double: 'tab\tnewline\nhexAuniBastral🚀slash\\',
      hexInt: 26,
      octInt: 15,
      folded: 'first line second line\nsecond paragraph',
      flow: { a: [1, 2], yes: true },
      indentless: ['item1', 'item2'],
    });
    expect(parseYamlData('')).toBeNull();
    expect(parseYamlData('# comment only\n  \n')).toBeNull();
  });

  it('reports 1-based line numbers on syntax, duplicate-key, and indentation errors', () => {
    const cases: readonly { name: string; yaml: string; line: number }[] = [
      {
        name: 'tab indentation',
        yaml: 'a: 1\nb:\n\tc: 2\n',
        line: 3,
      },
      {
        name: 'unterminated double quote',
        yaml: 'ok: 1\nbad: "missing end\n',
        line: 2,
      },
      {
        name: 'unterminated single quote',
        yaml: 'a: 1\nb: 2\nc: \'unclosed\n',
        line: 3,
      },
      {
        name: 'invalid escape',
        yaml: 'a: 1\nb: "bad\\qescape"\n',
        line: 2,
      },
      {
        name: 'unbalanced flow brackets',
        yaml: 'a: 1\nb: { x: [1, 2 }\n',
        line: 2,
      },
      {
        name: 'duplicate block key',
        yaml: 'first: 1\nsecond: 2\nfirst: 3\n',
        line: 3,
      },
      {
        name: 'duplicate flow key',
        yaml: 'ok: true\nrow: { id: r1, id: r2 }\n',
        line: 2,
      },
      {
        name: 'bad intermediate dedent',
        yaml: 'outer:\n    inner: 1\n  wrong: 2\n',
        line: 3,
      },
      {
        name: 'deeper indent after scalar',
        yaml: 'key: scalar\n  nested: 1\n',
        line: 2,
      },
      {
        name: 'sequence item mixed into mapping',
        yaml: 'a: 1\n- b\n',
        line: 2,
      },
      {
        name: 'multiple documents',
        yaml: 'a: 1\n---\nb: 2\n',
        line: 2,
      },
    ];

    for (const tc of cases) {
      let caught: unknown;
      try {
        parseYamlData(tc.yaml);
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.name).toBeInstanceOf(YamlDataError);
      const yamlErr = caught as YamlDataError;
      expect(yamlErr.line, tc.name).toBe(tc.line);
      expect(yamlErr.message, tc.name).toContain(`line ${tc.line}:`);
    }
  });

  it('round-trips every file and item in examples/rail-32plane-512su-8x100g and the shipped catalog', () => {
    const prefix = `${RAIL_EXAMPLE_FOLDER}/`;
    const exampleFiles = [...EXAMPLE_FILES_BY_REL_PATH.entries()].filter(([p]) => p.startsWith(prefix));
    expect(exampleFiles.length).toBe(10);

    for (const [relPath, rawText] of exampleFiles) {
      const parsed = relPath.endsWith('.json') ? (JSON.parse(rawText) as unknown) : parseYamlData(rawText);
      assertExactRoundTrip(parsed);
    }

    assertExactRoundTrip(loadedExample.folder.manifest);
    for (const device of loadedExample.project.devices) assertExactRoundTrip(device);
    for (const design of loadedExample.project.rackDesigns) assertExactRoundTrip(design);
    for (const topo of loadedExample.project.topologies) assertExactRoundTrip(topo);

    for (const device of SHIPPED_CATALOG.devices) assertExactRoundTrip(device);
    for (const rack of SHIPPED_CATALOG.racks) assertExactRoundTrip(rack);
    for (const optic of SHIPPED_CATALOG.optics) assertExactRoundTrip(optic);
    for (const cable of SHIPPED_CATALOG.cableMedia) assertExactRoundTrip(cable);
  });

  it(
    'round-trips the 20,992-rack generated layout with one rack per line in < 500 ms p50 for write and read',
    () => {
      expect(generatedLayout.assignments).toHaveLength(20_992);

      // Warm up & verify exact round-trip + idempotency + one-line-per-rack formatting
      const yaml = assertExactRoundTrip(generatedLayout);

      const marker = '\nassignments:\n';
      const idx = yaml.indexOf(marker);
      expect(idx).toBeGreaterThanOrEqual(0);
      const afterHeader = yaml.slice(idx + marker.length);
      const nextTopKey = afterHeader.search(/\n[^\s]/);
      const assignmentsBlock = (nextTopKey >= 0 ? afterHeader.slice(0, nextTopKey) : afterHeader).trimEnd();
      const assignmentLines = assignmentsBlock.split('\n');

      expect(assignmentLines).toHaveLength(20_992);
      for (let i = 0; i < assignmentLines.length; i++) {
        const ln = assignmentLines[i]!;
        expect(ln.startsWith('  - { id: ') && ln.endsWith(' }')).toBe(true);
      }

      // Measure p50 over 5 runs each for write and read
      const writeTimesMs: number[] = [];
      const readTimesMs: number[] = [];
      for (let run = 0; run < 5; run++) {
        const w0 = performance.now();
        const out = stringifyYamlData(generatedLayout);
        const w1 = performance.now();
        writeTimesMs.push(w1 - w0);

        const freshInput = ` ${out}`.slice(1);
        const r0 = performance.now();
        const parsed = parseYamlData(freshInput) as { assignments: unknown[] };
        const r1 = performance.now();
        expect(parsed.assignments).toHaveLength(20_992);
        readTimesMs.push(r1 - r0);
      }

      expect(median(writeTimesMs)).toBeLessThan(500);
      expect(median(readTimesMs)).toBeLessThan(500);
    },
    30_000,
  );
});
