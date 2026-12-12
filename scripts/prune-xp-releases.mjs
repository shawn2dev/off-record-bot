import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

export function pruneXpReleases(root = '/var/backups') {
  const candidates = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = /^off-record-release-([a-f0-9]{40})$/.exec(entry.name);
    if (!match) continue;
    const directory = join(root, entry.name);
    const verification = join(directory, 'verification.json');
    if (!entry.isDirectory() || !existsSync(verification)) {
      console.warn('Skipping an unverified release backup.', { directory });
      continue;
    }
    if (!lstatSync(verification).isFile())
      throw new Error(`Invalid release verification file: ${verification}`);
    const result = JSON.parse(readFileSync(verification, 'utf8'));
    const verified = result.commit === match[1] && result.integrity === 'ok';
    const legacyVerified =
      result.commit === undefined &&
      result.database?.integrity === 'ok' &&
      Number.isInteger(result.sourceHashes) &&
      result.sourceHashes > 0 &&
      result.publicApiHealth === 200 &&
      typeof result.service === 'string' &&
      result.service.includes('ActiveState=active') &&
      result.service.includes('SubState=running');
    if (!verified && !legacyVerified)
      throw new Error(`Invalid release verification: ${directory}`);
    const at = Date.parse(result.verifiedAt);
    if (!Number.isFinite(at))
      throw new Error(`Invalid release verification timestamp: ${directory}`);
    candidates.push({ directory, at });
  }
  candidates.sort(
    (left, right) =>
      right.at - left.at || left.directory.localeCompare(right.directory),
  );
  const removed = candidates.slice(3).map(({ directory }) => {
    if (!lstatSync(directory).isDirectory())
      throw new Error(`Release backup changed before removal: ${directory}`);
    rmSync(directory, { recursive: true });
    return directory;
  });
  return {
    kept: candidates.slice(0, 3).map(({ directory }) => directory),
    removed,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  console.log(JSON.stringify(pruneXpReleases()));
