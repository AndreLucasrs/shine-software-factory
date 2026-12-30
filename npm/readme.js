// npm and the Pi package gallery show the README of the published manifest. npm packs every README.*
// file and reads the manifest README again *after* packing, so the swap has to last until the
// publish is done: prepack puts npm/README.md in place of README.md and moves README.pt-BR.md aside;
// postpublish puts both GitHub READMEs back. After a plain `npm pack` or a failed publish, run
// `node npm/readme.js restore`.
import { copyFileSync, renameSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const at = (f) => join(root, f);
const moves = [['README.md', '.README.github.md'], ['README.pt-BR.md', '.README.pt-BR.github.md']];

if (process.argv[2] === 'pack') {
  for (const [file, saved] of moves) if (existsSync(at(file)) && !existsSync(at(saved))) renameSync(at(file), at(saved));
  copyFileSync(at('npm/README.md'), at('README.md'));
} else {
  for (const [file, saved] of moves) if (existsSync(at(saved))) renameSync(at(saved), at(file));
}
