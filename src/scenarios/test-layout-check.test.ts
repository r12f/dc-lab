import { describe, expect, it } from 'vitest';

interface FsPromises {
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
  mkdtemp(prefix: string): Promise<string>;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
}

interface ChildProcessMod {
  spawnSync(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; encoding?: 'utf8' },
  ): { status: number | null; stdout: string; stderr: string };
}

interface OsMod {
  tmpdir(): string;
}

interface PathMod {
  dirname(p: string): string;
  join(...parts: string[]): string;
}

interface UrlMod {
  fileURLToPath(url: URL): string;
}

async function loadHelpers() {
  const [fsMod, cpMod, osMod, pathMod, urlMod] = (await Promise.all([
    import(/* @vite-ignore */ `${'node:'}fs/promises`),
    import(/* @vite-ignore */ `${'node:'}child_process`),
    import(/* @vite-ignore */ `${'node:'}os`),
    import(/* @vite-ignore */ `${'node:'}path`),
    import(/* @vite-ignore */ `${'node:'}url`),
  ])) as [FsPromises, ChildProcessMod, OsMod, PathMod, UrlMod];
  const repoRoot = urlMod.fileURLToPath(new URL('../..', import.meta.url));
  const scriptPath = pathMod.join(repoRoot, 'scripts/check-test-layout.mjs');
  return { fsMod, cpMod, osMod, pathMod, repoRoot, scriptPath };
}

async function writeTree(
  fsMod: FsPromises,
  pathMod: PathMod,
  root: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = pathMod.join(root, rel);
    await fsMod.mkdir(pathMod.dirname(full), { recursive: true });
    await fsMod.writeFile(full, content, 'utf8');
  }
}

describe('test layout check script', () => {
  it('passes on the repository and rejects misplaced files, helper re-declarations, catalog-fixture imports, and stale allowlist entries', async () => {
    const { fsMod, cpMod, osMod, pathMod, repoRoot, scriptPath } = await loadHelpers();

    const repoRun = cpMod.spawnSync('node', [scriptPath, repoRoot], { encoding: 'utf8' });
    expect(repoRun.status, repoRun.stderr).toBe(0);
    expect(repoRun.stdout).toContain('test-layout ok:');

    const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-layout-check-'));
    try {
      const validDir = pathMod.join(tmp, 'valid');
      await writeTree(fsMod, pathMod, validDir, {
        'src/test/legacy-tests.txt': 'src/domain/__tests__/old.test.ts\n',
        'src/domain/__tests__/old.test.ts':
          "import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';\nfunction installFakeDom() {}\n",
        'src/domain/foo.ts': 'export const foo = 1;\n',
        'src/domain/foo.test.ts': "import { foo } from './foo';\nexpect(foo).toBe(1);\n",
        'src/scenarios/flow.test.tsx': 'export {};\n',
      });
      const validRun = cpMod.spawnSync('node', [scriptPath, validDir], { encoding: 'utf8' });
      expect(validRun.status, validRun.stderr).toBe(0);

      const badDir = pathMod.join(tmp, 'bad');
      await writeTree(fsMod, pathMod, badDir, {
        'src/test/legacy-tests.txt': 'src/domain/__tests__/gone.test.ts\n',
        'src/domain/orphan.test.ts': 'export {};\n',
        'src/features/demo/__tests__/widget.test.tsx': 'export {};\n',
        'src/features/demo/widget.tsx': 'export const Widget = () => null;\n',
        'src/features/demo/widget.test.tsx': [
          "import { BUILTIN_CATALOG_FOR_TESTS } from '../../domain/__tests__/catalog-fixture';",
          'function installFakeDom() { return null; }',
          'const setInputValue = () => {};',
          'class FakeElement {}',
          'void BUILTIN_CATALOG_FOR_TESTS; void installFakeDom; void setInputValue; void FakeElement;',
        ].join('\n'),
      });
      const badRun = cpMod.spawnSync('node', [scriptPath, badDir], { encoding: 'utf8' });
      expect(badRun.status).toBe(1);
      expect(badRun.stderr).toContain('stale entry "src/domain/__tests__/gone.test.ts"');
      expect(badRun.stderr).toContain('src/domain/orphan.test.ts: test file must sit next to its source');
      expect(badRun.stderr).toContain('src/features/demo/__tests__/widget.test.tsx: test file must sit next to its source');
      expect(badRun.stderr).toContain('src/features/demo/widget.test.tsx: must not import catalog-fixture');
      expect(badRun.stderr).toContain('re-declares kit helper "installFakeDom"');
      expect(badRun.stderr).toContain('re-declares kit helper "setInputValue"');
      expect(badRun.stderr).toContain('re-declares kit helper "FakeElement"');
    } finally {
      await fsMod.rm(tmp, { recursive: true, force: true });
    }
  });
});
