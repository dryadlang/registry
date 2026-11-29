import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseToml } from 'smol-toml';

const execFileAsync = promisify(execFile);

/** The format version this validator checks. Keep in step with the Oak specification. */
export const FORMAT_VERSION = 1;

const SEGMENT = '[a-z0-9][a-z0-9_-]{0,63}';
const NAME = new RegExp(`^(@${SEGMENT}/)?${SEGMENT}$`);
const MAX_ENTRY_SIZE = 16 * 1024;

/** Why an entry or the registry is not valid. */
export class RegistryError extends Error {}

/** The package name an entry path stands for, or throws. `packages/a/@acme/math.toml` is `@acme/math`. */
export function nameFromPath(file) {
  const parts = file.split('/');
  const [root, first, ...rest] = parts;
  if (root !== 'packages' || rest.length < 1 || rest.length > 2) {
    throw new RegistryError(`${file}: expected packages/<letter>/<name>.toml or packages/<letter>/@<scope>/<name>.toml`);
  }
  const last = rest.at(-1);
  if (!last.endsWith('.toml')) throw new RegistryError(`${file}: entry files end in .toml`);
  const name = [...rest.slice(0, -1), last.slice(0, -'.toml'.length)].join('/');
  if (!NAME.test(name)) {
    throw new RegistryError(`${file}: ${JSON.stringify(name)} is not a package name (lowercase letters, digits, - and _; at most 64 each; scope as @scope/name)`);
  }
  const expected = name.replace(/^@/, '')[0];
  if (first !== expected) throw new RegistryError(`${file}: the directory must be "${expected}", the first letter of the ${name.startsWith('@') ? 'scope' : 'name'}`);
  return name;
}

/** A repository URL git can be given safely: https, ssh or user@host:path. */
export function validateRepository(url) {
  if (typeof url !== 'string' || url === '') throw new RegistryError('`repository` must be a non-empty string');
  if (url.startsWith('-')) throw new RegistryError(`${url}: a URL cannot start with "-"`);
  if (/[\s\u0000-\u001f\u007f]/u.test(url)) throw new RegistryError(`${JSON.stringify(url)}: a URL cannot contain whitespace or control characters`);
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/\s]/.test(url)) return url;
  if (!/^(https|ssh):\/\/[^/]/.test(url)) throw new RegistryError(`${url}: use an https://, ssh:// or user@host:path git URL`);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new RegistryError(`${url}: use an https://, ssh:// or user@host:path git URL`);
  }
  if (!['https:', 'ssh:'].includes(parsed.protocol) || parsed.hostname === '') {
    throw new RegistryError(`${url}: use an https://, ssh:// or user@host:path git URL`);
  }
  if (parsed.protocol === 'https:' && (parsed.username || parsed.password)) throw new RegistryError(`${url}: a URL cannot carry credentials`);
  return url;
}

/** Parses the text of an entry file: exactly one field, `repository`. */
export function parseEntry(text) {
  let table;
  try {
    table = parseToml(text);
  } catch (error) {
    throw new RegistryError(`not valid TOML: ${error.message.split('\n')[0]}`);
  }
  const unknown = Object.keys(table).filter((key) => key !== 'repository');
  if (unknown.length > 0) throw new RegistryError(`unknown field ${unknown.map((k) => `\`${k}\``).join(', ')}: an entry has only \`repository\``);
  if (!('repository' in table)) throw new RegistryError('missing `repository`');
  return { repository: validateRepository(table.repository) };
}

/** Parses `registry.toml`. */
export function parseRoot(text) {
  let table;
  try {
    table = parseToml(text);
  } catch (error) {
    throw new RegistryError(`not valid TOML: ${error.message.split('\n')[0]}`);
  }
  const unknown = Object.keys(table).filter((key) => key !== 'version');
  if (unknown.length > 0) throw new RegistryError(`unknown field ${unknown.map((k) => `\`${k}\``).join(', ')}`);
  if (!('version' in table)) throw new RegistryError('missing `version`');
  if (table.version !== FORMAT_VERSION) throw new RegistryError(`format version ${JSON.stringify(table.version)} is not ${FORMAT_VERSION}`);
}

async function walk(dir, base = '') {
  const found = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const relative = base === '' ? item.name : `${base}/${item.name}`;
    if (item.isDirectory()) found.push(...(await walk(path.join(dir, item.name), relative)));
    else found.push({ relative, link: item.isSymbolicLink() });
  }
  return found;
}

/**
 * Checks the whole registry at `root`, without the network. Returns the
 * entries (`{ name, file, repository }`) and every problem found.
 */
export async function validateRegistry(root) {
  const errors = [];
  const entries = [];
  try {
    parseRoot(await readFile(path.join(root, 'registry.toml'), 'utf8'));
  } catch (error) {
    errors.push(`registry.toml: ${error.code === 'ENOENT' ? 'missing' : error.message}`);
  }
  let files = [];
  try {
    files = await walk(path.join(root, 'packages'), 'packages');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    errors.push('packages: missing');
  }
  const seen = new Map();
  for (const { relative: file, link } of files.sort((a, b) => a.relative.localeCompare(b.relative))) {
    if (file === 'packages/.gitkeep') continue;
    try {
      const name = nameFromPath(file);
      if (link) throw new RegistryError(`${file}: a symbolic link is not an entry`);
      const full = path.join(root, file);
      if ((await stat(full)).size > MAX_ENTRY_SIZE) throw new RegistryError(`${file}: larger than ${MAX_ENTRY_SIZE} bytes`);
      const { repository } = await readEntry(full, file);
      const normalised = repository.toLowerCase().replace(/\.git$|\/$/g, '');
      if (seen.has(normalised)) throw new RegistryError(`${file}: ${repository} is already listed as ${seen.get(normalised)}`);
      seen.set(normalised, name);
      entries.push({ name, file, repository });
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      errors.push(error.message);
    }
  }
  return { entries, errors };
}

async function readEntry(full, file) {
  try {
    return parseEntry(await readFile(full, 'utf8'));
  } catch (error) {
    throw new RegistryError(`${file}: ${error.message}`);
  }
}

/** The newest `vX.Y.Z` release tag in `git ls-remote --tags` output, or null. */
export function newestReleaseTag(lsRemote) {
  const tags = [...lsRemote.matchAll(/refs\/tags\/(v(\d+)\.(\d+)\.(\d+))(?:\^\{\})?$/gm)].map((m) => ({ tag: m[1], key: [m[2], m[3], m[4]].map(Number) }));
  tags.sort((a, b) => b.key[0] - a.key[0] || b.key[1] - a.key[1] || b.key[2] - a.key[2]);
  return tags[0]?.tag ?? null;
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https:ssh', LC_ALL: 'C', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };

/** Runs git; the default for `checkRemote`. */
export async function runGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: GIT_ENV, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

/**
 * Checks, on the network, that each entry's repository exists, has a release
 * tag and an `oak.toml` that names the package as listed. Returns problems.
 */
export async function checkRemote(entries, { git = runGit, readManifest = readFile } = {}) {
  const errors = [];
  for (const { name, file, repository } of entries) {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'registry-check-'));
    try {
      const tag = newestReleaseTag(await git(['ls-remote', '--tags', '--', repository]));
      if (tag === null) {
        errors.push(`${file}: ${repository} has no release tag (vX.Y.Z)`);
        continue;
      }
      await git(['clone', '--quiet', '--depth', '1', '--branch', tag, '--', repository, scratch]);
      const manifest = parseToml(await readManifest(path.join(scratch, 'oak.toml'), 'utf8'));
      const declared = manifest?.package?.name;
      if (declared !== name) errors.push(`${file}: ${repository} at ${tag} calls itself ${JSON.stringify(declared)}, not ${JSON.stringify(name)}`);
    } catch (error) {
      const reason = error.code === 'ENOENT' ? 'has no oak.toml' : (error.stderr || error.message).toString().trim().split('\n')[0];
      errors.push(`${file}: ${repository}: ${reason}`);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return errors;
}
