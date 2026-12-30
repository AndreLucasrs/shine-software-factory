// npm and the Pi package gallery show a README from inside the package. npm always packs every
// README.* file and may pick README.pt-BR.md, so while packing (prepack) this puts npm/README.md in
// place of README.md and moves README.pt-BR.md aside; postpack puts both GitHub READMEs back.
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
