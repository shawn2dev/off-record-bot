import { expect } from 'chai';
import { describe, it } from 'mocha';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

describe('Standalone crawler diagnostic', () => {
  it('prints one configured URL without an undeclared-variable failure', () => {
    const path = fileURLToPath(new URL('../src/crawler.js', import.meta.url));
    const result = spawnSync(process.execPath, [path], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).to.equal(undefined);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.trim()).to.match(
      /^https:\/\/www\.twidouga\.net\/ko\/ranking_t[12]\.php$/,
    );
  });
});
