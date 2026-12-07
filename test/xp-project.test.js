import { readFileSync, readdirSync } from 'node:fs';
import { expect } from 'chai';
import { describe, it } from 'mocha';

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

describe('Off Record project entrypoints', () => {
  it('uses the XP Gateway for default startup and guild command registration', () => {
    expect(manifest.name).to.equal('off-record-bot');
    expect(manifest.main).to.equal('src/xp-bot.js');
    expect(manifest.scripts.start).to.equal(manifest.scripts['xp:start']);
    expect(manifest.scripts.start).to.equal(
      'node --env-file-if-exists=.env src/xp-bot.js',
    );
    expect(manifest.scripts.register).to.equal(manifest.scripts['xp:register']);
    expect(manifest.scripts.register).to.equal(
      `${manifest.scripts.start} --register`,
    );
    expect(manifest.scripts).not.to.have.property('owner');
  });

  it('keeps API publishing explicit and separate from the dashboard Worker', () => {
    expect(manifest.scripts.publish).to.equal(
      'wrangler deploy --config deploy/xp/wrangler.toml',
    );
    for (const [directory, entrypoint] of [
      ['xp', 'xp-worker.js'],
      ['dashboard', 'xp-dashboard-worker.js'],
    ]) {
      const config = readFileSync(
        new URL(`../deploy/${directory}/wrangler.toml`, import.meta.url),
        'utf8',
      );
      expect(config).to.include(`main = "../../src/${entrypoint}"`);
    }
  });

  it('keeps runtime sources within the XP installer namespace', () => {
    const sources = readdirSync(new URL('../src/', import.meta.url)).filter(
      (name) => name.endsWith('.js'),
    );
    expect(sources.length).to.be.greaterThan(0);
    expect(sources.filter((name) => !name.startsWith('xp'))).to.deep.equal([]);
  });
});
