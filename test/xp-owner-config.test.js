import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'mocha';
import { readXpOwnerId, XP_OWNER_ID } from '../src/xp-settings.js';

describe('Private owner configuration', () => {
  it('rejects absent, invalid and non-string owner configuration instead of selecting a fallback principal', () => {
    for (const ownerId of [undefined, '', 'replace-me', '123', 123, null])
      assert.throws(
        () => readXpOwnerId({ XP_OWNER_ID: ownerId }),
        /XP_OWNER_ID/,
      );
    assert.equal(readXpOwnerId({ XP_OWNER_ID }), XP_OWNER_ID);
  });

  it('fails during module initialization before starting any services when private owner configuration is missing', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('./src/xp-settings.js');"],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: {},
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Set a valid XP_OWNER_ID/);
    assert.equal(result.stdout, '');
  });
});
