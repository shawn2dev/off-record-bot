import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, posix, resolve } from 'node:path';
import process from 'node:process';
import { PROFILE_TIERS, profileTierEmblemSvg } from '../src/xp-profile-tier.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv
  .slice(2)
  .filter((arg) => arg !== '--generate-profile-emblems');
const source = resolve(args[0] || join(root, '../off-record-bot-site'));
const output = resolve(args[1] || join(root, 'storage/dashboard-assets'));
const emblemFile = 'scripts/off-record-profile-emblems.js';
const emblems = PROFILE_TIERS.map(({ id }, index) => {
  const svg = profileTierEmblemSvg(index)
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\n', '\\n');
  return `  ${id}: '${svg}',`;
}).join('\n');
const emblemModule = `// Generated from the canonical profile tier SVG. Do not edit by hand.\n// Regenerate: npm run dashboard:build -- --generate-profile-emblems\nexport default Object.freeze({\n${emblems}\n});\n`;
if (process.argv.includes('--generate-profile-emblems')) {
  await writeFile(join(source, emblemFile), emblemModule);
}
const files = [
  'dashboard.html',
  'santa.html',
  'scripts/off-record-auth.js',
  'scripts/off-record-config.js',
  'scripts/off-record-core.js',
  'scripts/off-record-dashboard.js',
  'scripts/off-record-error.js',
  'scripts/off-record-locale.js',
  emblemFile,
  'scripts/off-record-standalone.js',
  'scripts/off-record-santa-standalone.js',
  'scripts/off-record-santa-page.js',
  'scripts/off-record-santa-game.js',
  'scripts/off-record-santa-engine.js',
  'scripts/off-record-santa-replay.js',
  'scripts/off-record-santa-audio.js',
  'scripts/off-record-santa-media.js',
  'widgets/off-record/off-record.css',
  'widgets/santa-game/santa-game.css',
  'widgets/santa-game/portrait.jpg',
  'widgets/santa-game/success.jpg',
  'widgets/santa-game/failure.jpg',
];
const contents = new Map();
const hash = createHash('sha256');
for (const file of files) {
  if (!(await stat(join(source, file))).isFile())
    throw new Error(`Missing dashboard source asset: ${file}`);
  const content = await readFile(join(source, file));
  if (file === emblemFile && content.toString('utf8') !== emblemModule)
    throw new Error(
      'Profile emblems are stale. Run npm run dashboard:build -- --generate-profile-emblems.',
    );
  contents.set(file, content);
  hash.update(file).update('\0').update(content).update('\0');
}
const version = hash.digest('hex').slice(0, 16);

function assetReference(file, reference) {
  const target = reference.startsWith('/')
    ? reference.slice(1)
    : posix.normalize(posix.join(posix.dirname(file), reference));
  return files.includes(target) ? `${reference}?v=${version}` : reference;
}

function versioned(file, content) {
  if (file.endsWith('.html'))
    return content
      .toString('utf8')
      .replace(
        /(\b(?:src|href)=)(['"])([^'"]+)\2/g,
        (_, prefix, quote, reference) =>
          `${prefix}${quote}${assetReference(file, reference)}${quote}`,
      );
  if (file.endsWith('.js'))
    return content
      .toString('utf8')
      .replace(
        /(\bfrom\s+|\bimport\s*(?:\(\s*)?)(['"])([^'"]+)\2/g,
        (_, prefix, quote, reference) =>
          `${prefix}${quote}${assetReference(file, reference)}${quote}`,
      )
      .replace(
        /(\bnew URL\(\s*)(['"])([^'"]+)\2(?=,\s*import\.meta\.url\))/g,
        (_, prefix, quote, reference) =>
          `${prefix}${quote}${assetReference(file, reference)}${quote}`,
      );
  if (file.endsWith('.css'))
    return content
      .toString('utf8')
      .replace(
        /(\burl\(\s*)(['"])([^'"]+)\2(\s*\))/g,
        (_, prefix, quote, reference, suffix) =>
          `${prefix}${quote}${assetReference(file, reference)}${quote}${suffix}`,
      );
  return content;
}

async function checkDirectory(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory())
      await checkDirectory(join(directory, entry.name), `${relative}/`);
    else if (!entry.isFile() || !files.includes(relative))
      throw new Error(
        `Unexpected dashboard output asset: ${relative}. Remove the stale file explicitly before building.`,
      );
  }
}
await mkdir(output, { recursive: true });
await checkDirectory(output);
for (const file of files) {
  await mkdir(resolve(output, file, '..'), { recursive: true });
  await writeFile(join(output, file), versioned(file, contents.get(file)));
}
console.log(
  `Prepared ${files.length} allowlisted dashboard assets (${version}).`,
);
