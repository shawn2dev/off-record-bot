import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'mocha';
import { pruneXpReleases } from '../scripts/prune-xp-releases.mjs';

describe('Verified release backup retention', () => {
  it('keeps the latest three verified releases and preserves manual and unfinished backups', () => {
    const root = mkdtempSync(join(tmpdir(), 'xp-release-retention-'));
    try {
      const directories = [];
      for (let index = 1; index <= 5; index++) {
        const commit = String(index).repeat(40);
        const directory = join(root, `off-record-release-${commit}`);
        mkdirSync(directory);
        directories.push(directory);
        writeFileSync(
          join(directory, 'verification.json'),
          JSON.stringify({
            ...(index === 1
              ? {
                  database: { integrity: 'ok' },
                  sourceHashes: 53,
                  publicApiHealth: 200,
                  service: 'ActiveState=active\nSubState=running',
                }
              : { commit, integrity: 'ok' }),
            verifiedAt: `2026-12-0${index}T00:00:00Z`,
          }),
        );
      }
      const manual = join(root, 'manual-reset-backup');
      const unfinished = join(root, `off-record-release-${'a'.repeat(40)}`);
      mkdirSync(manual);
      mkdirSync(unfinished);
      const result = pruneXpReleases(root);
      assert.deepEqual(result.removed, directories.slice(0, 2).reverse());
      assert.ok(existsSync(manual) && existsSync(unfinished));
      assert.ok(directories.slice(2).every(existsSync));
      assert.equal(pruneXpReleases(root).removed.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses malformed verification before deleting any backup', () => {
    const root = mkdtempSync(join(tmpdir(), 'xp-release-retention-'));
    try {
      const directory = join(root, `off-record-release-${'a'.repeat(40)}`);
      mkdirSync(directory);
      writeFileSync(join(directory, 'verification.json'), '{}');
      assert.throws(
        () => pruneXpReleases(root),
        /Invalid release verification/,
      );
      assert.ok(existsSync(directory));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
