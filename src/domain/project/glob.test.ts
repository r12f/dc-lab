import { describe, expect, it } from 'vitest';
import {
  compareFolderPaths,
  defaultPathForGlob,
  directoryForGlob,
  matchFolderGlob,
  matchGlobPaths,
  validateFolderGlob,
} from './glob';

describe('project-folder glob matching, validation, sorting, and default path derivation', () => {
  it.each([
    { pattern: 'devices/default.json', path: 'devices/default.json', expected: true },
    { pattern: 'devices/default.json', path: 'devices/other.json', expected: false },
    { pattern: 'devices/default.json', path: 'nested/devices/default.json', expected: false },
    { pattern: 'devices/*.json', path: 'devices/default.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/sub/1.json', expected: false },
    { pattern: 'devices/*.json', path: 'optics/1.json', expected: false },
    { pattern: 'devices*1.json', path: 'devices/1.json', expected: false },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw-64p-leaf.json', expected: true },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw--leaf.json', expected: true },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw-a/b-leaf.json', expected: false },
    { pattern: 'devices/?.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/?.json', path: 'devices/a.json', expected: true },
    { pattern: 'devices/?.json', path: 'devices/10.json', expected: false },
    { pattern: 'devices/?.json', path: 'devices/.json', expected: false },
    { pattern: 'devices?1.json', path: 'devices/1.json', expected: false },
    { pattern: 'devices/sw-??.json', path: 'devices/sw-01.json', expected: true },
    { pattern: 'devices/sw-??.json', path: 'devices/sw-1.json', expected: false },
    { pattern: 'devices/**/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'devices/tor/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'devices/dc1/row2/tor/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'optics/1.json', expected: false },
    { pattern: '**/devices/*.json', path: 'devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'tier0/devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'a/b/devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'devices/sub/1.json', expected: false },
    { pattern: '**/*.json', path: 'root.json', expected: true },
    { pattern: '**/*.json', path: 'devices/1.json', expected: true },
    { pattern: '**/*.json', path: 'a/b/c/1.json', expected: true },
    { pattern: 'devices/**/**/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**/**/*.json', path: 'devices/a/b/1.json', expected: true },
    { pattern: 'devices/**', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**', path: 'devices/a/b.json', expected: true },
    { pattern: 'devices/**', path: 'devices', expected: false },
    { pattern: '**', path: 'root.json', expected: true },
    { pattern: '**', path: 'a/b/c.json', expected: true },
    { pattern: 'devices/r+1(a)[2].*.json', path: 'devices/r+1(a)[2].v1.json', expected: true },
    { pattern: 'devices/r+1(a)[2].*.json', path: 'devices/r11(a)[2].v1.json', expected: false },
    { pattern: '*.json', path: 'main.dclab.json', expected: false },
    { pattern: '**/*.json', path: 'main.dclab.json', expected: false },
    { pattern: 'main.dclab.json', path: 'main.dclab.json', expected: false },
    { pattern: '*.yaml', path: 'main.dclab.yaml', expected: false },
    { pattern: '**/*.yaml', path: 'main.dclab.yaml', expected: false },
    { pattern: 'main.dclab.yaml', path: 'main.dclab.yaml', expected: false },
    { pattern: '**', path: 'main.dclab.json', expected: false },
    { pattern: '**', path: 'main.dclab.yaml', expected: false },
  ])('matchFolderGlob($pattern, $path) -> $expected', ({ pattern, path, expected }) => {
    expect(matchFolderGlob(pattern, path)).toBe(expected);
  });

  it.each([
    '',
    '/devices/*.json',
    '/main.dclab.json',
    'C:/devices/*.json',
    'c:devices/*.json',
    '../devices/*.json',
    'devices/../optics/*.json',
    'devices/..',
    '..',
    './devices/*.json',
    'devices/./*.json',
    '.',
    'devices\\*.json',
    'devices\\default.json',
    'devices/',
    'devices//*.json',
  ])('rejects invalid glob path %j', (badPattern) => {
    expect(validateFolderGlob(badPattern)).toBeDefined();
    expect(matchFolderGlob(badPattern, 'devices/1.json')).toBe(false);
    expect(matchGlobPaths(badPattern, ['devices/1.json'])).toEqual([]);
  });

  it('sorts matched paths in deterministic Unicode code-point order', () => {
    const unsorted = [
      'devices/b.json',
      'devices/2.json',
      'devices/10.json',
      'devices/A.json',
      'devices/1.json',
      'main.dclab.json',
    ];
    expect(matchGlobPaths('devices/*.json', unsorted)).toEqual([
      'devices/1.json',
      'devices/10.json',
      'devices/2.json',
      'devices/A.json',
      'devices/b.json',
    ]);
    expect(compareFolderPaths('devices/10.json', 'devices/2.json')).toBeLessThan(0);
    expect(compareFolderPaths('devices/A.json', 'devices/a.json')).toBeLessThan(0);
  });

  it.each([
    ['devices/*.json', 'devices/default.json'],
    ['devices/*.yaml', 'devices/default.yaml'],
    ['devices/**/*.json', 'devices/default.json'],
    ['devices/**/*.yaml', 'devices/default.yaml'],
    ['**/devices/**/*.json', 'devices/default.json'],
    ['devices/default.json', 'devices/default.json'],
    ['devices/sw-*.json', 'devices/sw-default.json'],
    ['*.json', 'default.json'],
    ['devices/**', 'devices/default.json'],
  ])('defaultPathForGlob(%j) -> %j', (pattern, expected) => {
    expect(defaultPathForGlob(pattern)).toBe(expected);
  });

  it.each([
    ['racks/*.yaml', 'racks'],
    ['racks/default.json', 'racks'],
    ['custom/sub/racks/**/*.yaml', 'custom/sub/racks'],
    ['**/layouts/*.yaml', 'layouts'],
    ['*.yaml', ''],
  ])('directoryForGlob(%j) -> %j', (pattern, expected) => {
    expect(directoryForGlob(pattern)).toBe(expected);
  });
});
