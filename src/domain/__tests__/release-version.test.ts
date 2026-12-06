import { describe, expect, it } from 'vitest';

interface ReleaseResult {
  version: string;
  tag: string;
  previousTag: string | null;
  initial: boolean;
}

interface ReleaseVersionModule {
  computeNextRelease(opts: { bump?: string; tags?: readonly string[]; packageVersion: string }): ReleaseResult;
  highestReleaseTag(tags: readonly string[]): { version: string; tag: string } | null;
}

interface FsPromises {
  mkdtemp(prefix: string): Promise<string>;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
}

interface ChildProcessMod {
  spawnSync(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string | undefined>; encoding?: 'utf8' },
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

async function loadReleaseModule(): Promise<ReleaseVersionModule> {
  const moduleUrl = new URL('../../../scripts/release-version.mjs', import.meta.url).href;
  return (await import(/* @vite-ignore */ moduleUrl)) as ReleaseVersionModule;
}

async function loadNodeHelpers() {
  const [fsMod, cpMod, osMod, pathMod, urlMod] = (await Promise.all([
    import(/* @vite-ignore */ `${'node:'}fs/promises`),
    import(/* @vite-ignore */ `${'node:'}child_process`),
    import(/* @vite-ignore */ `${'node:'}os`),
    import(/* @vite-ignore */ `${'node:'}path`),
    import(/* @vite-ignore */ `${'node:'}url`),
  ])) as [FsPromises, ChildProcessMod, OsMod, PathMod, UrlMod];
  const scriptPath = urlMod.fileURLToPath(new URL('../../../scripts/release-version.mjs', import.meta.url));
  const proc = (globalThis as { process?: { execPath?: string; env?: Record<string, string | undefined> } }).process;
  const nodeBin = proc?.execPath ?? 'node';
  const baseEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(proc?.env ?? {})) {
    if (!k.startsWith('GIT_')) baseEnv[k] = v;
  }
  return { fsMod, cpMod, osMod, pathMod, scriptPath, nodeBin, baseEnv };
}

describe('scripts/release-version.mjs', () => {
  it('returns package.json version unchanged on the first release when no semver tags exist', async () => {
    const { computeNextRelease } = await loadReleaseModule();

    for (const bump of ['patch', 'minor', 'major']) {
      expect(computeNextRelease({ bump, tags: [], packageVersion: '0.1.0' })).toEqual({
        version: '0.1.0',
        tag: 'v0.1.0',
        previousTag: null,
        initial: true,
      });
    }
  });

  it('bumps patch, minor, and major from v0.1.0', async () => {
    const { computeNextRelease } = await loadReleaseModule();

    expect(computeNextRelease({ bump: 'patch', tags: ['v0.1.0'], packageVersion: '0.1.0' })).toEqual({
      version: '0.1.1',
      tag: 'v0.1.1',
      previousTag: 'v0.1.0',
      initial: false,
    });
    expect(computeNextRelease({ bump: 'minor', tags: ['v0.1.0'], packageVersion: '0.1.0' })).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0',
      previousTag: 'v0.1.0',
      initial: false,
    });
    expect(computeNextRelease({ bump: 'major', tags: ['v0.1.0'], packageVersion: '0.1.0' })).toEqual({
      version: '1.0.0',
      tag: 'v1.0.0',
      previousTag: 'v0.1.0',
      initial: false,
    });
  });

  it('ignores non-semver and pre-release tags', async () => {
    const { computeNextRelease, highestReleaseTag } = await loadReleaseModule();

    const nonReleaseTags = [
      'v1.0.0-rc.1',
      'v2.0.0-alpha.1',
      'v0.9.0+build.42',
      '0.5.0',
      'release-2026',
      'v1.2',
      'v1.2.3.4',
      'v01.2.3',
    ];

    expect(highestReleaseTag(nonReleaseTags)).toBeNull();
    expect(computeNextRelease({ bump: 'patch', tags: nonReleaseTags, packageVersion: '0.1.0' })).toEqual({
      version: '0.1.0',
      tag: 'v0.1.0',
      previousTag: null,
      initial: true,
    });

    expect(
      computeNextRelease({
        bump: 'patch',
        tags: [...nonReleaseTags, 'v0.2.3'],
        packageVersion: '0.1.0',
      }),
    ).toEqual({
      version: '0.2.4',
      tag: 'v0.2.4',
      previousTag: 'v0.2.3',
      initial: false,
    });
  });

  it('selects the highest semver version numerically over lexicographical or tag order', async () => {
    const { computeNextRelease } = await loadReleaseModule();

    expect(
      computeNextRelease({
        bump: 'patch',
        tags: ['v0.10.0', 'v0.9.9', 'v0.2.0', 'v0.1.5'],
        packageVersion: '0.1.0',
      }),
    ).toEqual({
      version: '0.10.1',
      tag: 'v0.10.1',
      previousTag: 'v0.10.0',
      initial: false,
    });

    expect(
      computeNextRelease({
        bump: 'minor',
        tags: ['v1.2.9', 'v1.10.0', 'v1.3.0'],
        packageVersion: '0.1.0',
      }),
    ).toEqual({
      version: '1.11.0',
      tag: 'v1.11.0',
      previousTag: 'v1.10.0',
      initial: false,
    });
  });

  it('rejects invalid bump values and invalid package.json versions', async () => {
    const { computeNextRelease } = await loadReleaseModule();

    expect(() => computeNextRelease({ bump: 'prerelease', tags: ['v0.1.0'], packageVersion: '0.1.0' })).toThrow(
      /Invalid bump/,
    );
    expect(() => computeNextRelease({ bump: 'patch', tags: [], packageVersion: 'v0.1.0' })).toThrow(
      /Invalid package\.json version/,
    );
  });

  it('reads tags from a real git repo and picks highest semver over a more recent lower tag', async () => {
    const { fsMod, cpMod, osMod, pathMod, scriptPath, nodeBin, baseEnv } = await loadNodeHelpers();
    const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-release-ver-'));
    try {
      const git = (args: string[]) => cpMod.spawnSync('git', args, { cwd: tmp, env: baseEnv, encoding: 'utf8' });
      expect(git(['init']).status).toBe(0);
      expect(git(['config', 'user.email', 'test@example.com']).status).toBe(0);
      expect(git(['config', 'user.name', 'Test User']).status).toBe(0);

      await fsMod.writeFile(pathMod.join(tmp, 'package.json'), JSON.stringify({ name: 'dc-lab', version: '0.1.0' }), 'utf8');
      expect(git(['add', 'package.json']).status).toBe(0);
      expect(git(['commit', '-m', 'c1']).status).toBe(0);

      const first = cpMod.spawnSync(nodeBin, [scriptPath, '--bump', 'minor', '--json'], {
        cwd: tmp,
        env: baseEnv,
        encoding: 'utf8',
      });
      expect(first.status).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual({
        version: '0.1.0',
        tag: 'v0.1.0',
        previousTag: null,
        initial: true,
      });

      expect(git(['tag', 'v0.10.0']).status).toBe(0);
      await fsMod.writeFile(pathMod.join(tmp, 'note.txt'), 'second\n', 'utf8');
      expect(git(['add', 'note.txt']).status).toBe(0);
      expect(git(['commit', '-m', 'c2']).status).toBe(0);
      expect(git(['tag', 'v0.2.0']).status).toBe(0);
      expect(git(['tag', 'v9.0.0-rc.1']).status).toBe(0);

      const next = cpMod.spawnSync(nodeBin, [scriptPath, '--bump', 'patch'], {
        cwd: tmp,
        env: baseEnv,
        encoding: 'utf8',
      });
      expect(next.status).toBe(0);
      expect(next.stdout.trim()).toBe('0.10.1');

      const bad = cpMod.spawnSync(nodeBin, [scriptPath, '--bump', 'bogus'], {
        cwd: tmp,
        env: baseEnv,
        encoding: 'utf8',
      });
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain('Invalid bump');
    } finally {
      await fsMod.rm(tmp, { recursive: true, force: true });
    }
  });
});
