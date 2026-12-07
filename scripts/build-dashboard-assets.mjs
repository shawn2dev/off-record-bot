import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(process.argv[2] || join(root, '../off-record-bot-site'));
const output = join(root, 'storage/dashboard-assets');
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
for (const file of files) {
  if (!(await stat(join(source, file))).isFile())
    throw new Error(`Missing dashboard source asset: ${file}`);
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
  await copyFile(join(source, file), join(output, file));
}
console.log(`Prepared ${files.length} allowlisted dashboard assets.`);
