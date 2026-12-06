#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const VALID_BUMPS = new Set(['patch', 'minor', 'major']);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return { major, minor, patch, version: `${major}.${minor}.${patch}` };
}

export function parseReleaseTag(raw) {
  if (typeof raw !== 'string') return null;
  const m = RELEASE_TAG_RE.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const version = `${major}.${minor}.${patch}`;
  return { major, minor, patch, version, tag: `v${version}` };
}

export function compareSemver(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function highestReleaseTag(tags) {
  let highest = null;
  for (const tag of tags) {
    const parsed = parseReleaseTag(tag);
    if (!parsed) continue;
    if (!highest || compareSemver(parsed, highest) > 0) {
      highest = parsed;
    }
  }
  return highest;
}

export function bumpSemver(semver, bump) {
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`Invalid bump "${bump}". Expected one of: patch, minor, major.`);
  }
  if (bump === 'major') {
    const major = semver.major + 1;
    return { major, minor: 0, patch: 0, version: `${major}.0.0` };
  }
  if (bump === 'minor') {
    const minor = semver.minor + 1;
    return { major: semver.major, minor, patch: 0, version: `${semver.major}.${minor}.0` };
  }
  const patch = semver.patch + 1;
  return { major: semver.major, minor: semver.minor, patch, version: `${semver.major}.${semver.minor}.${patch}` };
}

export function computeNextRelease({ bump = 'patch', tags = [], packageVersion }) {
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`Invalid bump "${bump}". Expected one of: patch, minor, major.`);
  }
  const highest = highestReleaseTag(tags);
  if (!highest) {
    const base = parseSemver(packageVersion);
    if (!base) {
      throw new Error(`Invalid package.json version "${packageVersion}". Expected MAJOR.MINOR.PATCH.`);
    }
    return {
      version: base.version,
      tag: `v${base.version}`,
      previousTag: null,
      initial: true,
    };
  }
  const next = bumpSemver(highest, bump);
  return {
    version: next.version,
    tag: `v${next.version}`,
    previousTag: highest.tag,
    initial: false,
  };
}

export function parseCliArgs(argv) {
  let bump = 'patch';
  let json = false;
  let cwd = process.cwd();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--bump') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --bump.');
      bump = value;
      i += 1;
    } else if (arg.startsWith('--bump=')) {
      bump = arg.slice('--bump='.length);
    } else if (arg === '--cwd') {
      const value = argv[i + 1];
      if (!value || !value.trim()) throw new Error('Missing value for --cwd.');
      cwd = resolve(value);
      i += 1;
    } else if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (!value.trim()) throw new Error('Missing value for --cwd.');
      cwd = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { bump, json, cwd };
}

function readPackageVersion(cwd) {
  const pkgPath = join(cwd, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

function readGitTags(cwd) {
  const output = execFileSync('git', ['tag', '--list'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function main() {
  try {
    const { bump, json, cwd } = parseCliArgs(process.argv.slice(2));
    const packageVersion = readPackageVersion(cwd);
    const tags = readGitTags(cwd);
    const result = computeNextRelease({ bump, tags, packageVersion });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${result.version}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main();
}
