// npm and the Pi package gallery show the README inside the package. This swaps in npm/README.md
// while the package is packed (prepack) and puts the GitHub README back afterwards (postpack).
import { copyFileSync, renameSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = join(root, 'README.md');
const saved = join(root, '.README.github.md');

if (process.argv[2] === 'pack') {
  if (!existsSync(saved)) copyFileSync(readme, saved);
  copyFileSync(join(root, 'npm', 'README.md'), readme);
} else if (existsSync(saved)) {
  renameSync(saved, readme);
}
