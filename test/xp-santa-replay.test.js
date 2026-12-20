import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { Buffer } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { XpStore } from '../src/xp-store.js';
import { XpLogs } from '../src/xp-logs.js';
import { XpSantaGame } from '../src/xp-santa.js';
import { XpApi } from '../src/xp-api.js';
import { XpQuiz } from '../src/xp-quiz.js';
import {
  readSantaReplay,
  santaReplaySignals,
  SANTA_REVIEW_GUILD_ID,
  SANTA_REVIEW_CHANNEL_ID,
  SANTA_REPLAY_RETENTION_MS,
} from '../src/xp-santa-replay.js';
import { emptySantaReplay } from './santa-replay-fixture.js';

function recorded(ticks, events) {
  const bytes = Buffer.alloc(events.length * 16);
  events.forEach((event, index) => {
    const offset = index * 16;
    bytes.writeUInt32LE(event.tick, offset);
    bytes[offset + 4] = event.direction;
    bytes[offset + 5] = event.touch ?? 0;
    bytes.writeFloatLE(event.x ?? 0, offset + 8);
    bytes.writeFloatLE(event.y ?? 0, offset + 12);
  });
  return { ticks, input: gzipSync(bytes).toString('base64url') };
}
describe('Seeded Santa replay records', () => {
  let store, game, logs, now;
  const guildId = SANTA_REVIEW_GUILD_ID;
  const userId = '123456789012345678';
  beforeEach(() => {
    now = 1800000000000;
    store = new XpStore(':memory:');
    store.activate(guildId, userId, now);
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(guildId, userId);
    logs = new XpLogs(store, { guildId, clock: () => now, discord: {} });
    game = new XpSantaGame({ store, clock: () => now, logs });
  });
  afterEach(() => store.close());

  it('links reward history to the personal best instead of the first payout, preserving ties and payout metadata', () => {
    const history = new XpQuiz({
      store,
      db: store.database,
      guildId,
      clock: () => now,
    });
    const finish = (id, elapsedMs) => {
      game.start(guildId, userId, id);
      now += elapsedMs;
      game.finish(guildId, userId, id, elapsedMs, emptySantaReplay(elapsedMs));
      return store.database
        .prepare(
          'SELECT * FROM xp_santa_replays WHERE guild_id=? AND user_id=? AND run_id=?',
        )
        .get(guildId, userId, id);
    };
    const first = finish('first-payout', 120000);
    const before = history.rewards().items[0];
    assert.equal(before.replayId, first.id);
    const best = finish('highest', 180000);
    finish('lower', 130000);
    finish('tied', 180000);
    const after = history.rewards().items;
    assert.equal(after.length, 1);
    assert.deepEqual(after[0], {
      ...before,
      attempts: 4,
      replayId: best.id,
      replayExpiresAt: best.expires_at,
    });
    assert.equal(game.replay(guildId, after[0].replayId).elapsedMs, 180000);
    assert.equal(
      store.database
        .prepare('SELECT run_id,replay_id FROM xp_santa_rewards')
        .get().run_id,
      'first-payout',
    );
    assert.equal(
      store.database.prepare('SELECT replay_id FROM xp_santa_rewards').get()
        .replay_id,
      first.id,
    );
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
  });

  it('never substitutes a lower replay for an expired or unrecorded best and leaves reward history readable', () => {
    const history = new XpQuiz({
      store,
      db: store.database,
      guildId,
      clock: () => now,
    });
    for (const [id, elapsedMs] of [
      ['first-payout', 120000],
      ['highest', 180000],
      ['lower', 130000],
    ]) {
      game.start(guildId, userId, id);
      now += elapsedMs;
      game.finish(guildId, userId, id, elapsedMs, emptySantaReplay(elapsedMs));
    }
    const best = store.database
      .prepare("SELECT * FROM xp_santa_replays WHERE run_id='highest'")
      .get();
    now = best.expires_at;
    assert.equal(history.rewards().items[0].replayId, best.id);
    assert.equal(history.rewards().items[0].replayExpiresAt, now);
    game.cleanup();
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_replays').get()
        .n,
      1,
    );
    assert.equal(history.rewards().items[0].replayId, null);
    assert.equal(history.rewards().items[0].amountXp, 1225);
    assert.equal(game.rankings(guildId, userId).own.elapsedMs, 180000);
    store.database
      .prepare('UPDATE xp_santa_bests SET elapsed_ms=600000,achieved_at=?')
      .run(now - SANTA_REPLAY_RETENTION_MS * 2);
    assert.equal(history.rewards().items[0].replayId, null);
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
  });

  it('keeps a start seed stable on retries and saves failed and successful replays without duplicating rewards', () => {
    const first = game.start(guildId, userId, 'failure');
    assert.ok(
      Number.isInteger(first.seed) &&
        first.seed >= 0 &&
        first.seed <= 4294967295,
    );
    assert.deepEqual(game.start(guildId, userId, 'failure'), first);
    game.finish(guildId, userId, 'failure', 0, emptySantaReplay(0));
    const equivalent = {
      ticks: 1,
      input: gzipSync(Buffer.alloc(0), { level: 1 }).toString('base64url'),
    };
    assert.notEqual(equivalent.input, emptySantaReplay(0).input);
    game.finish(guildId, userId, 'failure', 0, equivalent);
    game.start(guildId, userId, 'success');
    now += 120000;
    game.finish(guildId, userId, 'success', 120000, emptySantaReplay(120000));
    const reward = store.database
      .prepare('SELECT * FROM xp_santa_rewards')
      .get();
    assert.match(reward.replay_id, /^[a-f0-9]{32}$/);
    const success = game.replay(guildId, reward.replay_id);
    assert.equal(success.elapsedMs, 120000);
    assert.equal(success.attempts, 2);
    assert.equal(
      success.expiresAt - success.createdAt,
      SANTA_REPLAY_RETENTION_MS,
    );
    assert.equal(success.rulesVersion, 4);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_replays').get()
        .n,
      2,
    );
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
    const changed = recorded(7200, [{ tick: 1, direction: 1 }]);
    assert.throws(
      () => game.finish(guildId, userId, 'success', 120000, changed),
      { code: 'SANTA_REPLAY_INVALID' },
    );
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
  });

  it('detects conservative repeated keyboard patterns, excludes regular mobile sampling and posts a durable no-ping summary once', async () => {
    const events = Array.from({ length: 48 }, (_, index) => ({
      tick: index * 60,
      direction: [0, 2, 8, 6][index % 4],
    }));
    const replay = recorded(3000, events);
    const signals = santaReplaySignals(
      readSantaReplay(replay, 50000).events,
      50000,
    );
    assert.ok(signals.includes('REGULAR_INPUT'));
    assert.ok(signals.includes('REPEATED_SEQUENCE'));
    assert.deepEqual(
      santaReplaySignals(
        events.map((event) => ({ ...event, touch: 1 })),
        50000,
      ),
      [],
    );
    assert.deepEqual(santaReplaySignals(events, 5000), []);
    game.start(guildId, userId, 'suspected');
    now += 50000;
    game.finish(guildId, userId, 'suspected', 50000, replay);
    game.finish(guildId, userId, 'suspected', 50000, replay);
    const rows = store.database
      .prepare('SELECT * FROM xp_log_deliveries')
      .all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel_id, SANTA_REVIEW_CHANNEL_ID);
    const body = JSON.parse(rows[0].payload_json);
    assert.match(body.embeds[0].title, /의심 패턴/);
    assert.match(body.embeds[0].description, /확정된 것은 아닙니다/);
    assert.match(JSON.stringify(body), /events\/santa#replay=[a-f0-9]{32}/);
    assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false });
    const delivered = [];
    logs.discord.logMessage = async (channel, payload) => {
      delivered.push({ channel, payload });
      return { id: '234567890123456789' };
    };
    await logs.tick();
    await logs.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].channel, SANTA_REVIEW_CHANNEL_ID);
    assert.equal(store.member(guildId, userId).xp_milli, 0);
  });

  it('requires quiz management before looking up replays and expires data at thirty days while preserving scores and claims', async () => {
    game.start(guildId, userId, 'success');
    now += 120000;
    game.finish(guildId, userId, 'success', 120000, emptySantaReplay(120000));
    const id = store.database
      .prepare('SELECT replay_id FROM xp_santa_rewards')
      .get().replay_id;
    const api = { config: { guildId }, santa: game };
    const route = (permissions, query = '') =>
      XpApi.prototype.route.call(
        api,
        'GET',
        new URL(`/api/santa/replays/${id}${query}`, 'https://api.test'),
        null,
        { actor: { userId }, permissions },
      );
    await assert.rejects(route([]), { code: 'FORBIDDEN' });
    assert.equal((await route(['quiz.manage'])).id, id);
    await assert.rejects(route(['quiz.manage'], '?guildId=other'), {
      code: 'INVALID_REQUEST',
    });

    it('flags a third substantial identical input trace without labelling ordinary irregular input or granting repeat rewards', () => {
      const events = Array.from({ length: 24 }, (_, index) => ({
        tick: index * index + index * 40,
        direction: index % 9,
      }));
      const replay = recorded(3000, events);
      assert.deepEqual(
        santaReplaySignals(readSantaReplay(replay, 50000).events, 50000),
        [],
      );
      for (let run = 0; run < 3; run += 1) {
        game.start(guildId, userId, `same-${run}`);
        now += 50000;
        game.finish(guildId, userId, `same-${run}`, 50000, replay);
      }
      const rows = store.database
        .prepare(
          'SELECT signals_json FROM xp_santa_replays ORDER BY created_at',
        )
        .all();
      assert.deepEqual(
        rows.map((row) => JSON.parse(row.signals_json)),
        [[], [], ['REPEATED_TRACE']],
      );
      assert.equal(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_log_deliveries')
          .get().n,
        1,
      );
      game.start(guildId, userId, 'ten-minutes');
      now += 600000;
      assert.throws(
        () =>
          game.finish(
            guildId,
            userId,
            'ten-minutes',
            600001,
            emptySantaReplay(600001),
          ),
        { code: 'SANTA_SCORE_INVALID' },
      );
      assert.equal(
        game.finish(
          guildId,
          userId,
          'ten-minutes',
          600000,
          emptySantaReplay(600000),
        ).reward.state,
        'awarded',
      );
      assert.equal(store.member(guildId, userId).xp_milli, 1225000);
    });
    assert.throws(() => game.replay('other-guild', id), {
      code: 'SANTA_REPLAY_EXPIRED',
    });
    now += SANTA_REPLAY_RETENTION_MS - 1;
    assert.equal(game.replay(guildId, id).id, id);
    now += 1;
    assert.throws(() => game.replay(guildId, id), {
      code: 'SANTA_REPLAY_EXPIRED',
    });
    game.cleanup();
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_replays').get()
        .n,
      0,
    );
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_rewards').get()
        .n,
      1,
    );
    assert.equal(game.rankings(guildId, userId).own.elapsedMs, 120000);
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
  });

  it('rejects malformed and oversized traces and rolls back all replay, reward and alert writes on failure', () => {
    game.start(guildId, userId, 'invalid');
    now += 50000;
    for (const replay of [
      null,
      { ticks: 36001, input: 'eA' },
      { ticks: 1, input: 'eA' },
      recorded(3000, [{ tick: 3000, direction: 0 }]),
      recorded(3000, [{ tick: 1, direction: 9 }]),
      recorded(3000, [
        { tick: 2, direction: 0 },
        { tick: 1, direction: 8 },
      ]),
      recorded(3000, [{ tick: 1, direction: 4, touch: 1, x: NaN, y: 300 }]),
    ]) {
      assert.throws(
        () => game.finish(guildId, userId, 'invalid', 50000, replay),
        { code: 'SANTA_REPLAY_INVALID' },
      );
    }
    const bomb = {
      ticks: 3000,
      input: gzipSync(Buffer.alloc(576001)).toString('base64url'),
    };
    assert.throws(() => readSantaReplay(bomb, 50000), {
      code: 'SANTA_REPLAY_INVALID',
    });
    const replay = recorded(
      3000,
      Array.from({ length: 48 }, (_, index) => ({
        tick: index * 60,
        direction: [0, 2, 8, 6][index % 4],
      })),
    );
    store.database.exec(
      "CREATE TRIGGER fail_review BEFORE INSERT ON xp_log_deliveries BEGIN SELECT RAISE(ABORT,'review failure'); END;",
    );
    assert.throws(
      () => game.finish(guildId, userId, 'invalid', 50000, replay),
      /review failure/,
    );
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_replays').get()
        .n,
      0,
    );
    assert.equal(
      store.database.prepare('SELECT finished_at FROM xp_santa_runs').get()
        .finished_at,
      null,
    );
    assert.equal(game.rankings(guildId, userId).own, null);
  });
});
