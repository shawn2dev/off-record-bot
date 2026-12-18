import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XpStore } from '../src/xp-store.js';
import { XpSantaGame, SANTA_RUN_TTL_MS } from '../src/xp-santa.js';

describe('Santa survival records', () => {
  let store, game, now;
  const guild = 'guild';
  const user = 'member';
  beforeEach(() => {
    store = new XpStore(':memory:');
    now = 1000000;
    game = new XpSantaGame({ store, clock: () => now });
    store.activate(guild, user, now);
  });
  afterEach(() => store.close());
  const failsWith = (action, code) => {
    expect(action).to.throw().with.property('code', code);
  };

  it('requires an owned, current server start and rejects inflated, invalid and altered duplicate scores', () => {
    game.start(guild, user, 'run');
    now += 5000;
    game.start(guild, user, 'run');
    for (const value of [
      -1,
      0.1,
      '5000',
      NaN,
      Infinity,
      SANTA_RUN_TTL_MS + 1,
      6001,
    ])
      failsWith(
        () => game.finish(guild, user, 'run', value),
        'SANTA_SCORE_INVALID',
      );
    failsWith(
      () => game.finish(guild, 'other', 'run', 5000),
      'SANTA_RUN_EXPIRED',
    );
    failsWith(
      () => game.finish('other-guild', user, 'run', 5000),
      'SANTA_RUN_EXPIRED',
    );
    const result = game.finish(guild, user, 'run', 5000);
    expect(result.own).to.deep.equal({
      userId: user,
      elapsedMs: 5000,
      rank: 1,
    });
    now += 1000;
    expect(game.finish(guild, user, 'run', 5000)).to.deep.equal(result);
    failsWith(
      () => game.finish(guild, user, 'run', 5001),
      'SANTA_SCORE_INVALID',
    );
    expect(game.rankings(guild, user).own.elapsedMs).to.equal(5000);
  });

  it('keeps only personal bests, limits the list to 20, and finds an own rank below that list', () => {
    const score = (id, elapsedMs, key) => {
      store.activate(guild, id, now);
      game.start(guild, id, key);
      now += elapsedMs;
      return game.finish(guild, id, key, elapsedMs);
    };
    expect(game.rankings(guild, user)).to.deep.equal({ items: [], own: null });
    score(user, 1000, 'first');
    score(user, 500, 'worse');
    expect(game.rankings(guild, user).own.elapsedMs).to.equal(1000);
    score(user, 2000, 'better');
    for (let index = 0; index < 21; index++)
      score(`member-${index}`, 3000 + index * 1000, `run-${index}`);
    const result = game.rankings(guild, user);
    expect(result.items).to.have.length(20);
    expect(result.items.map((row) => row.rank)).to.deep.equal(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(result.items[0].elapsedMs).to.equal(23000);
    expect(result.own).to.deep.equal({
      userId: user,
      elapsedMs: 2000,
      rank: 22,
    });
    score('tied', 23000, 'tied');
    expect(
      game
        .rankings(guild, 'tied')
        .items.slice(0, 3)
        .map((row) => row.rank),
    ).to.deep.equal([1, 1, 3]);
    store.database
      .prepare('UPDATE xp_members SET active=0 WHERE guild_id=? AND user_id=?')
      .run(guild, 'member-20');
    expect(game.rankings(guild, user).own.rank).to.equal(22);
    expect(game.rankings('other-guild', user)).to.deep.equal({
      items: [],
      own: null,
    });
  });

  it('invalidates earlier tabs, expires abandoned sessions and rolls back a failed score write atomically', () => {
    game.start(guild, user, 'old');
    game.start(guild, user, 'current');
    failsWith(() => game.finish(guild, user, 'old', 0), 'SANTA_RUN_EXPIRED');
    store.database
      .exec(`CREATE TRIGGER fail_santa BEFORE INSERT ON xp_santa_bests
      BEGIN SELECT RAISE(ABORT,'score failure'); END;`);
    expect(() => game.finish(guild, user, 'current', 0)).to.throw(
      'score failure',
    );
    expect(
      store.database.prepare('SELECT finished_at FROM xp_santa_runs').get()
        .finished_at,
    ).to.equal(null);
    store.database.exec('DROP TRIGGER fail_santa');
    expect(game.finish(guild, user, 'current', 0).own.elapsedMs).to.equal(0);
    game.start(guild, user, 'abandoned');
    now += SANTA_RUN_TTL_MS;
    failsWith(
      () => game.finish(guild, user, 'abandoned', 100),
      'SANTA_RUN_EXPIRED',
    );
    game.start(guild, 'other', 'cleanup');
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_runs').get().n,
    ).to.equal(1);
  });

  it('upgrades schema 23 without changing existing XP and persists runs and bests across restarts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'off-record-santa-'));
    let disk;
    try {
      const path = join(directory, 'xp.sqlite');
      disk = new XpStore(path);
      disk.activate(guild, user, now);
      const profile = disk.profile(guild, user);
      disk.database.exec(
        'DROP TABLE xp_santa_runs; DROP TABLE xp_santa_bests; PRAGMA user_version=23;',
      );
      disk.close();
      disk = new XpStore(path);
      expect(
        disk.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(24);
      expect(disk.profile(guild, user)).to.deep.equal(profile);
      new XpSantaGame({ store: disk, clock: () => now }).start(
        guild,
        user,
        'persistent',
      );
      disk.close();
      disk = new XpStore(path);
      now += 300000;
      const resumed = new XpSantaGame({ store: disk, clock: () => now });
      resumed.finish(guild, user, 'persistent', 300000);
      disk.close();
      disk = new XpStore(path);
      expect(
        new XpSantaGame({ store: disk }).rankings(guild, user).own.elapsedMs,
      ).to.equal(300000);
    } finally {
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
