import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/validate.mjs';
import {
  checkRemote, nameFromPath, runGit, newestReleaseTag, parseEntry, parseRoot, RegistryError, validateRegistry, validateRepository,
} from '../scripts/lib/validate.mjs';

const GOOD = 'repository = "https://github.com/acme/math"\n';

async function registry(files, root = 'version = 1\n') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'registry-test-'));
  if (root !== null) await writeFile(path.join(dir, 'registry.toml'), root);
  await mkdir(path.join(dir, 'packages'), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

const fails = (fn, pattern) => assert.throws(fn, (error) => error instanceof RegistryError && pattern.test(error.message), String(pattern));

test('paths name the package and put it under its first letter', () => {
  assert.equal(nameFromPath('packages/g/geom.toml'), 'geom');
  assert.equal(nameFromPath('packages/a/@acme/math.toml'), '@acme/math');
  assert.equal(nameFromPath('packages/9/9lives.toml'), '9lives');
  fails(() => nameFromPath('packages/x/geom.toml'), /directory must be "g", the first letter of the name/);
  fails(() => nameFromPath('packages/x/@acme/math.toml'), /must be "a", the first letter of the scope/);
  fails(() => nameFromPath('geom.toml'), /expected packages/);
  fails(() => nameFromPath('packages/g/geom'), /end in \.toml/);
  fails(() => nameFromPath('packages/g/a/b/geom.toml'), /expected packages/);
  fails(() => nameFromPath('packages/g/Geom.toml'), /not a package name/);
  fails(() => nameFromPath('packages/g/@acme.toml'), /not a package name|first letter/);
  fails(() => nameFromPath('packages/g/geom/x.toml'), /not a package name/);
});

test('repositories are https, ssh or scp-like, and safe for git', () => {
  for (const ok of ['https://github.com/acme/math', 'ssh://git@example.com/acme/math.git', 'git@github.com:acme/math.git']) {
    assert.equal(validateRepository(ok), ok);
  }
  const bad = [
    ['', /non-empty/], [5, /non-empty/], ['-oProxyCommand=x@h:p', /start with "-"/], ['https://x.test/a b', /whitespace/],
    ['http://x.test/a', /use an https/], ['file:///srv/a', /use an https/], ['nonsense', /use an https/], ['https:///a', /use an https/],
    ['https://user:pw@x.test/a', /credentials/],
  ];
  for (const [url, pattern] of bad) fails(() => validateRepository(url), pattern);
});

test('an entry has exactly one field', () => {
  assert.deepEqual(parseEntry(GOOD), { repository: 'https://github.com/acme/math' });
  fails(() => parseEntry(''), /missing `repository`/);
  fails(() => parseEntry(`${GOOD}version = "1"`), /unknown field `version`/);
  fails(() => parseEntry('repository = ['), /not valid TOML/);
  fails(() => parseEntry('repository = 5'), /non-empty string/);
});

test('the root names a format version this validator checks', () => {
  parseRoot('# registry\nversion = 1\n');
  fails(() => parseRoot(''), /missing `version`/);
  fails(() => parseRoot('version = 2'), /format version 2/);
  fails(() => parseRoot('version = 1\nname = "x"'), /unknown field `name`/);
  fails(() => parseRoot('version = ['), /not valid TOML/);
});

test('a valid registry is accepted and its entries returned', async () => {
  const dir = await registry({
    'packages/a/@acme/math.toml': GOOD,
    'packages/g/geom.toml': 'repository = "git@github.com:acme/geom.git"\n',
    'packages/.gitkeep': '',
  });
  const { entries, errors } = await validateRegistry(dir);
  assert.deepEqual(errors, []);
  assert.deepEqual(entries.map((e) => e.name), ['@acme/math', 'geom']);
  await rm(dir, { recursive: true });
});

test('every problem is reported, not only the first', async () => {
  const dir = await registry({
    'packages/a/@acme/math.toml': GOOD,
    'packages/a/@acme/dup.toml': 'repository = "https://github.com/Acme/Math.git"\n',
    'packages/x/geom.toml': GOOD,
    'packages/h/http.toml': 'repository = "http://x.test/a"\n',
    'packages/n/notes.txt': 'x',
    'packages/w/wide.toml': `repository = "https://x.test/a"\n# ${'x'.repeat(20000)}\n`,
  }, null);
  await symlink('../../a/@acme/math.toml', path.join(dir, 'packages/l-link.toml')).catch(() => {});
  await mkdir(path.join(dir, 'packages/l'), { recursive: true });
  await symlink('../a/@acme/math.toml', path.join(dir, 'packages/l/linked.toml'));
  const { errors } = await validateRegistry(dir);
  const text = errors.join('\n');
  for (const expected of [
    'registry.toml: missing', 'is already listed as @acme/dup', 'directory must be "g"', 'packages/h/http.toml: http://x.test/a: use an https',
    'entry files end in .toml', 'larger than 16384 bytes', 'a symbolic link is not an entry',
  ]) assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), expected);
  await rm(dir, { recursive: true });
});

test('a registry without packages or with a bad root is reported', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'registry-test-'));
  const { errors } = await validateRegistry(dir);
  assert.deepEqual(errors, ['registry.toml: missing', 'packages: missing']);
  await writeFile(path.join(dir, 'registry.toml'), 'version = 9');
  assert.match((await validateRegistry(dir)).errors[0], /registry\.toml: format version 9/);
  await rm(dir, { recursive: true });
});

test('the newest release tag ignores pre-releases and peels annotated tags', () => {
  const out = [
    'a\trefs/tags/v1.2.0', 'b\trefs/tags/v1.10.0', 'c\trefs/tags/v1.10.0^{}', 'd\trefs/tags/v2.0.0-rc.1', 'e\trefs/tags/latest', 'f\trefs/tags/v1.9.9',
  ].join('\n');
  assert.equal(newestReleaseTag(out), 'v1.10.0');
  assert.equal(newestReleaseTag('a\trefs/tags/v2.0.0-rc.1\n'), null);
  assert.equal(newestReleaseTag(''), null);
});

function fakeGit({ tags, manifest, failClone }) {
  return async (args) => {
    if (args[0] === 'ls-remote') return tags;
    if (failClone) throw Object.assign(new Error('x'), { stderr: 'fatal: repository not found\nmore' });
    return '';
  };
}

test('the network check needs a release tag, an oak.toml and the same name', async () => {
  const entry = { name: 'geom', file: 'packages/g/geom.toml', repository: 'https://x.test/geom' };
  const manifest = (name) => async () => `[package]\nname = "${name}"\nversion = "1.0.0"\n`;
  const run = (git, readManifest) => checkRemote([entry], { git, readManifest });

  assert.deepEqual(await run(fakeGit({ tags: 'a\trefs/tags/v1.0.0' }), manifest('geom')), []);
  assert.match((await run(fakeGit({ tags: '' }), manifest('geom')))[0], /has no release tag/);
  assert.match((await run(fakeGit({ tags: 'a\trefs/tags/v1.0.0' }), manifest('other')))[0], /at v1\.0\.0 calls itself "other", not "geom"/);
  assert.match((await run(fakeGit({ tags: 'a\trefs/tags/v1.0.0' }), async () => '[x]\n'))[0], /calls itself undefined/);
  assert.match((await run(fakeGit({ tags: 'a\trefs/tags/v1.0.0' }), async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }))[0], /has no oak\.toml/);
  assert.match((await run(fakeGit({ tags: 'a\trefs/tags/v1.0.0', failClone: true }), manifest('geom')))[0], /fatal: repository not found$/);
});

test('the command line reports problems and chooses what to check on the network', async () => {
  const dir = await registry({ 'packages/g/geom.toml': GOOD.replace('acme/math', 'acme/geom'), 'packages/a/@acme/math.toml': GOOD });
  const lines = { log: [], error: [] };
  const log = { log: (m) => lines.log.push(m), error: (m) => lines.error.push(m) };
  assert.equal(await main({ root: dir, args: [], log }), 0);
  assert.deepEqual(lines.log, ['2 packages, 0 problems']);

  const asked = [];
  const git = async (args) => { asked.push(args[0] === 'ls-remote' ? args.at(-1) : null); return args[0] === 'ls-remote' ? '' : ''; };
  assert.equal(await main({ root: dir, args: ['--remote', 'packages/g/geom.toml'], log, git }), 1);
  assert.deepEqual(asked.filter(Boolean), ['https://github.com/acme/geom']);
  assert.match(lines.error[0], /^error: packages\/g\/geom\.toml: .* has no release tag/);

  await writeFile(path.join(dir, 'registry.toml'), 'version = 3');
  assert.equal(await main({ root: dir, args: [], log }), 1);
  await rm(dir, { recursive: true });
});

test('git is run without a shell and its output returned', async () => {
  assert.match(await runGit(['--version']), /^git version/);
  await assert.rejects(runGit(['no-such-command']), (error) => error.code === 1 && error.stderr.length > 0);
});
