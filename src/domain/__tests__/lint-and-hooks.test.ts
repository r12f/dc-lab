import { describe, expect, it } from 'vitest';

interface FsPromises {
  chmod(path: string, mode: number): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
  mkdtemp(prefix: string): Promise<string>;
  readFile(path: string | URL, encoding: 'utf8'): Promise<string>;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  stat(path: string | URL): Promise<{ mode: number }>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
}

interface ChildProcessMod {
  spawnSync(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string | undefined>; encoding?: 'utf8'; shell?: boolean },
  ): { status: number | null; stdout: string; stderr: string };
}

interface OsMod {
  tmpdir(): string;
}

interface PathMod {
  join(...parts: string[]): string;
}

interface UrlMod {
  fileURLToPath(url: URL): string;
}

interface EslintMessage {
  ruleId: string | null;
  severity: number;
}

interface EslintMod {
  ESLint: new (opts: { cwd: string }) => {
    lintText(code: string, opts: { filePath: string }): Promise<{ messages: EslintMessage[] }[]>;
    isPathIgnored(filePath: string): Promise<boolean>;
  };
}

async function loadNodeHelpers() {
  const [fsMod, cpMod, osMod, pathMod, urlMod, eslintMod] = (await Promise.all([
    import(/* @vite-ignore */ `${'node:'}fs/promises`),
    import(/* @vite-ignore */ `${'node:'}child_process`),
    import(/* @vite-ignore */ `${'node:'}os`),
    import(/* @vite-ignore */ `${'node:'}path`),
    import(/* @vite-ignore */ `${'node:'}url`),
    import(/* @vite-ignore */ `${'es'}lint`),
  ])) as [FsPromises, ChildProcessMod, OsMod, PathMod, UrlMod, EslintMod];
  const repoRoot = urlMod.fileURLToPath(new URL('../../..', import.meta.url));
  return { fsMod, cpMod, osMod, pathMod, repoRoot, ESLint: eslintMod.ESLint };
}

function cleanGitEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
  const base = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  if (extra) Object.assign(env, extra);
  return env;
}

describe('ESLint config and git pre-commit hook', () => {
  it('enforces react-hooks and typescript-eslint errors and ignores dist/ and node_modules/', async () => {
    const { ESLint, pathMod, repoRoot } = await loadNodeHelpers();
    const eslint = new ESLint({ cwd: repoRoot });

    const [conditionalHook] = await eslint.lintText(
      `import { useState } from 'react';
export function Bad({ flag }: { flag: boolean }) {
  if (flag) {
    const [n] = useState(0);
    return <div>{n}</div>;
  }
  return null;
}
`,
      { filePath: pathMod.join(repoRoot, 'src/example-bad-hook.tsx') },
    );
    expect(conditionalHook.messages).toContainEqual(
      expect.objectContaining({ ruleId: 'react-hooks/rules-of-hooks', severity: 2 }),
    );

    const [missingDep] = await eslint.lintText(
      `import { useEffect } from 'react';
export function BadEffect({ value, onRun }: { value: number; onRun: (v: number) => void }) {
  useEffect(() => {
    onRun(value);
  }, []);
  return null;
}
`,
      { filePath: pathMod.join(repoRoot, 'src/example-bad-effect.tsx') },
    );
    expect(missingDep.messages).toContainEqual(
      expect.objectContaining({ ruleId: 'react-hooks/exhaustive-deps', severity: 2 }),
    );

    const [unusedVar] = await eslint.lintText('export function f() { const unused = 1; return 2; }\n', {
      filePath: pathMod.join(repoRoot, 'src/example-unused.ts'),
    });
    expect(unusedVar.messages).toContainEqual(
      expect.objectContaining({ ruleId: '@typescript-eslint/no-unused-vars', severity: 2 }),
    );

    expect(await eslint.isPathIgnored(pathMod.join(repoRoot, 'dist/bundle.js'))).toBe(true);
    expect(await eslint.isPathIgnored(pathMod.join(repoRoot, 'node_modules/pkg/index.js'))).toBe(true);
  });

  it('prepare activates .githooks inside a git checkout and is a no-op outside one', async () => {
    const { fsMod, cpMod, osMod, pathMod, repoRoot } = await loadNodeHelpers();
    const pkg = JSON.parse(await fsMod.readFile(pathMod.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.lint).toBe('eslint . --max-warnings 0');
    expect(pkg.scripts.check).toBe('npm run check:test-layout && npm run lint && npm run typecheck && npm test');
    expect(pkg.scripts.prepare).toBeTruthy();

    const env = cleanGitEnv();
    const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-hooks-'));
    try {
      const repoDir = pathMod.join(tmp, 'repo');
      const nonRepoChild = pathMod.join(repoDir, 'unpacked-sub');
      await fsMod.mkdir(nonRepoChild, { recursive: true });

      const init = cpMod.spawnSync('git', ['init'], { cwd: repoDir, env, encoding: 'utf8' });
      expect(init.status).toBe(0);

      // Running prepare inside a non-git subdirectory must NOT mutate the parent repo's hooksPath.
      const noop = cpMod.spawnSync(pkg.scripts.prepare, [], {
        cwd: nonRepoChild,
        env,
        encoding: 'utf8',
        shell: true,
      });
      expect(noop.status).toBe(0);
      const before = cpMod.spawnSync('git', ['config', '--get', 'core.hooksPath'], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
      });
      expect(before.status).not.toBe(0);

      // Running prepare at the git checkout root configures core.hooksPath = .githooks.
      const act = cpMod.spawnSync(pkg.scripts.prepare, [], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
        shell: true,
      });
      expect(act.status).toBe(0);
      const after = cpMod.spawnSync('git', ['config', '--get', 'core.hooksPath'], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
      });
      expect(after.status).toBe(0);
      expect(after.stdout.trim()).toBe('.githooks');
    } finally {
      await fsMod.rm(tmp, { recursive: true, force: true });
    }
  });

  it('pre-commit hook is executable and blocks commits when npm run check fails', async () => {
    const { fsMod, cpMod, osMod, pathMod, repoRoot } = await loadNodeHelpers();
    const hookSrc = pathMod.join(repoRoot, '.githooks/pre-commit');
    const st = await fsMod.stat(hookSrc);
    expect(st.mode & 0o111).not.toBe(0);

    const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-precommit-'));
    try {
      const repoDir = pathMod.join(tmp, 'repo');
      const binDir = pathMod.join(tmp, 'bin');
      const hooksDir = pathMod.join(repoDir, '.githooks');
      await fsMod.mkdir(hooksDir, { recursive: true });
      await fsMod.mkdir(binDir, { recursive: true });
      await fsMod.copyFile(hookSrc, pathMod.join(hooksDir, 'pre-commit'));
      await fsMod.chmod(pathMod.join(hooksDir, 'pre-commit'), 0o755);

      const baseEnv = cleanGitEnv();
      const git = (args: string[], env = baseEnv) =>
        cpMod.spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8' });

      expect(git(['init']).status).toBe(0);
      expect(git(['config', 'user.email', 'test@example.com']).status).toBe(0);
      expect(git(['config', 'user.name', 'Test User']).status).toBe(0);
      expect(git(['config', 'core.hooksPath', '.githooks']).status).toBe(0);

      await fsMod.writeFile(pathMod.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
      expect(git(['add', 'a.txt']).status).toBe(0);

      const shimPath = pathMod.join(binDir, 'npm');
      await fsMod.writeFile(
        shimPath,
        '#!/usr/bin/env sh\necho "SHIM_ARGS:$*" >&2\nexit "${SHIM_EXIT:-0}"\n',
        'utf8',
      );
      await fsMod.chmod(shimPath, 0o755);

      const envWithShim = (exitCode: string) =>
        cleanGitEnv({
          PATH: `${binDir}:${baseEnv.PATH ?? ''}`,
          SHIM_EXIT: exitCode,
        });

      const rejected = git(['commit', '-m', 'should fail'], envWithShim('1'));
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain('SHIM_ARGS:run check');

      const accepted = git(['commit', '-m', 'should pass'], envWithShim('0'));
      expect(accepted.status).toBe(0);
      expect(accepted.stderr).toContain('SHIM_ARGS:run check');
    } finally {
      await fsMod.rm(tmp, { recursive: true, force: true });
    }
  });
});
