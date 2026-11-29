import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRemote, validateRegistry } from './lib/validate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `node scripts/validate.mjs` checks the layout and every entry offline.
 * `--remote FILE…` also checks, on the network, the entries in those files.
 */
export async function main({ root = ROOT, args = [], log = console, git } = {}) {
  const { entries, errors } = await validateRegistry(root);
  const at = args.indexOf('--remote');
  if (at !== -1) {
    const wanted = new Set(args.slice(at + 1));
    const chosen = entries.filter((entry) => wanted.has(entry.file));
    errors.push(...(await checkRemote(chosen, git ? { git } : {})));
    log.log(`Checked ${chosen.length} entries on the network`);
  }
  for (const error of errors) log.error(`error: ${error}`);
  log.log(`${entries.length} packages, ${errors.length} problems`);
  return errors.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main({ args: process.argv.slice(2) });
}
