import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, posix, resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(process.argv[2] || join(root, '../off-record-bot-site'));
const output = resolve(
  process.argv[3] || join(root, 'storage/dashboard-assets'),
);
const files = [
  'dashboard.html',
  'scripts/off-record-auth.js',
  'scripts/off-record-config.js',
  'scripts/off-record-core.js',
  'scripts/off-record-dashboard.js',
  'scripts/off-record-error.js',
  'scripts/off-record-locale.js',
  'scripts/off-record-standalone.js',
  'widgets/off-record/off-record.css',
];
const contents = new Map();
const hash = createHash('sha256');
for (const file of files) {
  if (!(await stat(join(source, file))).isFile())
    throw new Error(`Missing dashboard source asset: ${file}`);
  const content = await readFile(join(source, file), 'utf8');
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
    return content.replace(
      /(\b(?:src|href)=)(['"])([^'"]+)\2/g,
      (_, prefix, quote, reference) =>
        `${prefix}${quote}${assetReference(file, reference)}${quote}`,
    );
  if (file.endsWith('.js'))
    return content.replace(
      /(\bfrom\s+|\bimport\s*(?:\(\s*)?)(['"])([^'"]+)\2/g,
      (_, prefix, quote, reference) =>
        `${prefix}${quote}${assetReference(file, reference)}${quote}`,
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
