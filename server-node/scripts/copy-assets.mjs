// Copies the non-TypeScript files that `src` imports at runtime (the i18n
// catalogs and the server-log translation table) into `dist`. tsc emits the
// JavaScript for a JSON import but never the file itself, so a build without
// this step would fail on the first catalog read.
import { cpSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const src = new URL('../src', import.meta.url).pathname;
const out = new URL('../dist', import.meta.url).pathname;

function* jsonFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* jsonFiles(full);
    else if (entry.endsWith('.json')) yield full;
  }
}

let copied = 0;
for (const file of jsonFiles(src)) {
  const target = join(out, relative(src, file));
  cpSync(file, target);
  copied += 1;
}
cpSync(join(src, 'plugin-runtime/worker.js'), join(out, 'plugin-runtime/worker.js'));
console.log(`copied ${copied} JSON files and the plugin worker into dist`);
