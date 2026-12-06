#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const LEGACY_ALLOWLIST_PATH = 'src/test/legacy-tests.txt';

export const KIT_HELPER_NAMES = [
  'FakeDocument',
  'FakeElement',
  'FakeNode',
  'clickButton',
  'createRawDirectory',
  'decodeStream',
  'exampleProjectDirectory',
  'findAllByText',
  'findButtonByText',
  'findByLabel',
  'findByText',
  'findElements',
  'installFakeDom',
  'loadExampleFolder',
  'loadExampleProject',
  'makeLib',
  'render',
  'renderModule',
  'restoreFakeDomGlobals',
  'selectOptionsOf',
  'setCheckbox',
  'setInputValue',
  'setSelectValue',
  'typeText',
];

const TEST_FILE_RE = /\.test\.tsx?$/;
const STATIC_CATALOG_FIXTURE_RE =
  /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*['"][^'"]*catalog-fixture(?:\.[jt]s)?['"]/m;
const DYNAMIC_CATALOG_FIXTURE_RE =
  /(?:^|[^\w$."'`])\bimport\s*\(\s*['"][^'"]*catalog-fixture(?:\.[jt]s)?['"]\s*\)/m;

const HELPER_NAME_ALT = KIT_HELPER_NAMES.join('|');
const HELPER_DECL_RE = new RegExp(
  `(?:^|[;\\n])\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+(${HELPER_NAME_ALT})\\b|class\\s+(${HELPER_NAME_ALT})\\b|(?:const|let|var)\\s+(${HELPER_NAME_ALT})\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)\\s*=>|[a-zA-Z_$][\\w$]*\\s*=>|function\\b))`,
  'gm',
);

function toPosix(relPath) {
  return relPath.split(sep).join(posix.sep);
}

function walkTestFiles(dir, rootDir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(full, rootDir, out);
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(toPosix(relative(rootDir, full)));
    }
  }
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

export function loadLegacyAllowlist(rootDir) {
  const allowlistFile = join(rootDir, LEGACY_ALLOWLIST_PATH);
  if (!existsSync(allowlistFile)) {
    return { entries: new Set(), errors: [`Missing allowlist file: ${LEGACY_ALLOWLIST_PATH}`] };
  }
  const raw = readFileSync(allowlistFile, 'utf8');
  const entries = new Set();
  const errors = [];
  for (const [idx, rawLine] of raw.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (entries.has(line)) {
      errors.push(`${LEGACY_ALLOWLIST_PATH}:${idx + 1}: duplicate entry "${line}"`);
      continue;
    }
    entries.add(line);
    if (!existsSync(join(rootDir, line))) {
      errors.push(`${LEGACY_ALLOWLIST_PATH}:${idx + 1}: stale entry "${line}" does not exist`);
    }
  }
  return { entries, errors };
}

export function isConformingLocation(rootDir, relPath) {
  if (relPath.split('/').includes('__tests__')) return false;
  if (relPath.startsWith('src/scenarios/')) return true;

  const base = relPath.replace(TEST_FILE_RE, '');
  const dir = dirname(join(rootDir, relPath));
  const unitName = base.slice(base.lastIndexOf('/') + 1);
  return existsSync(join(dir, `${unitName}.ts`)) || existsSync(join(dir, `${unitName}.tsx`));
}

export function findHelperRedeclarations(source) {
  const stripped = stripComments(source);
  const found = new Set();
  HELPER_DECL_RE.lastIndex = 0;
  let match;
  while ((match = HELPER_DECL_RE.exec(stripped)) !== null) {
    const name = match[1] ?? match[2] ?? match[3];
    if (name) found.add(name);
  }
  return [...found].sort();
}

export function checkTestLayout(rootDir = process.cwd()) {
  const resolvedRoot = resolve(rootDir);
  const srcDir = join(resolvedRoot, 'src');
  const errors = [];

  if (!existsSync(srcDir)) {
    return { ok: false, checked: 0, allowlisted: 0, errors: ['Missing src/ directory'] };
  }

  const { entries: allowlist, errors: allowlistErrors } = loadLegacyAllowlist(resolvedRoot);
  errors.push(...allowlistErrors);

  const testFiles = [];
  walkTestFiles(srcDir, resolvedRoot, testFiles);
  testFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const relPath of testFiles) {
    if (allowlist.has(relPath)) continue;

    if (!isConformingLocation(resolvedRoot, relPath)) {
      errors.push(
        `${relPath}: test file must sit next to its source as <unit>.test.ts(x) or live under src/scenarios/`,
      );
    }

    const content = readFileSync(join(resolvedRoot, relPath), 'utf8');
    const stripped = stripComments(content);
    if (STATIC_CATALOG_FIXTURE_RE.test(stripped) || DYNAMIC_CATALOG_FIXTURE_RE.test(stripped)) {
      errors.push(`${relPath}: must not import catalog-fixture; use builders in src/test/builders.ts`);
    }

    if (!relPath.startsWith('src/test/')) {
      for (const name of findHelperRedeclarations(content)) {
        errors.push(`${relPath}: re-declares kit helper "${name}"; import it from src/test/ instead`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    checked: testFiles.length,
    allowlisted: allowlist.size,
    errors,
  };
}

function main() {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
  const result = checkTestLayout(targetDir);
  if (!result.ok) {
    for (const err of result.errors) {
      process.stderr.write(`test-layout error: ${err}\n`);
    }
    process.stderr.write(
      `test-layout failed: ${result.errors.length} error(s) across ${result.checked} test files (${result.allowlisted} legacy allowlisted)\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `test-layout ok: ${result.checked} test files checked (${result.allowlisted} legacy allowlisted)\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
