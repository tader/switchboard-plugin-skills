import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only execute pinned release sources, never a caller-selected revision.
const releases = new Map([
  ['1.0.0', '6c56eff7683bb3c999e69afcb2e1eacb34470eb8'],
  ['1.1.0', '067a2f19b36aea85b3e49101be5b9b31d2f17b52'],
  ['1.2.0', 'daa78b6c0888e8ee2151649b55be0ef23b6c0813'],
]);

export async function releasedLibrary(root: string, version: string) {
  const sha = releases.get(version);
  if (!sha) throw Error('Unsupported fixture version');
  const dir = join(root, 'release');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const name of ['store.ts', 'document.ts']) {
    const source = execFileSync('git', ['--no-replace-objects', 'show', sha + ':plugins/skills/' + name], {
      cwd: new URL('../', import.meta.url),
    });
    writeFileSync(join(dir, name), source);
  }
  return (await import(pathToFileURL(join(dir, 'store.ts')).href)).Library;
}
