import fs from 'node:fs';
import path from 'node:path';

// One-time port helper: turn the Go i18n catalogs and key constants into the
// JSON/TS copies server-node ships, so no YAML runtime dependency is needed and
// the key list stays identical to the Go gateway's.

const repoRoot = path.resolve(import.meta.dirname, '../..');
const outDir = path.join(repoRoot, 'server-node/src/i18n');

function convertYaml(file) {
  const entries = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const sep = text.indexOf(':');
    if (sep < 1) continue;
    let value = text.slice(sep + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    entries[text.slice(0, sep)] = value;
  }
  return entries;
}

fs.mkdirSync(path.join(outDir, 'locales'), { recursive: true });
for (const lang of ['en', 'zh-CN', 'zh-TW']) {
  const entries = convertYaml(path.join(repoRoot, 'i18n/locales', `${lang}.yaml`));
  fs.writeFileSync(
    path.join(outDir, 'locales', `${lang}.json`),
    `${JSON.stringify(entries, null, 2)}\n`,
  );
  console.log(lang, Object.keys(entries).length);
}

const goKeys = fs.readFileSync(path.join(repoRoot, 'i18n/keys.go'), 'utf8');
const lines = [];
for (const [, name, key] of goKeys.matchAll(/^\t(Msg[A-Za-z0-9_]+)\s*=\s*"([^"]+)"$/gm)) {
  lines.push(`export const ${name} = '${key}';`);
}
fs.writeFileSync(
  path.join(outDir, 'keys.ts'),
  `/**
 * Port of i18n/keys.go: the message keys of locales/*.json, for text the backend
 * translates itself — errors returned to AI clients, emails and notifications.
 * Web console messages are not listed here; the web console translates them
 * (see common/message).
 */

${lines.join('\n')}
`,
);
console.log('keys.ts', lines.length);
