import { XpApiError } from './xp-api-errors.js';

export const SANTA_RUN_TTL_MS = 24 * 60 * 60 * 1000;
export const SANTA_RULES_VERSION = 2;
const CLOCK_TOLERANCE_MS = 1000;
const activeScores = `
  FROM xp_santa_bests s JOIN xp_members m USING(guild_id,user_id)
  WHERE s.guild_id=? AND m.active=1`;

export class XpSantaGame {
  constructor({ store, clock = Date.now }) {
    this.store = store;
    this.database = store.database;
    this.clock = clock;
  }

  start(guildId, userId, id) {
    const now = this.clock();
    return this.store.transaction(() => {
      const current = this.database
        .prepare('SELECT * FROM xp_santa_runs WHERE guild_id=? AND user_id=?')
        .get(guildId, userId);
      if (current?.id === id) {
        if (current.expires_at <= now || current.finished_at !== null)
          throw new XpApiError('SANTA_RUN_EXPIRED', 409);
        return { id };
      }
      this.database
        .prepare(
          `DELETE FROM xp_santa_runs WHERE rowid IN
          (SELECT rowid FROM xp_santa_runs WHERE expires_at<=? LIMIT 100)`,
        )
        .run(now);
      this.database
        .prepare(
          `
          INSERT INTO xp_santa_runs(guild_id,user_id,id,started_at,expires_at)
          VALUES(?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
          id=excluded.id,started_at=excluded.started_at,expires_at=excluded.expires_at,
          elapsed_ms=NULL,finished_at=NULL`,
        )
        .run(guildId, userId, id, now, now + SANTA_RUN_TTL_MS);
      return { id };
    });
  }

  finish(guildId, userId, id, elapsedMs) {
    if (
      !Number.isSafeInteger(elapsedMs) ||
      elapsedMs < 0 ||
      elapsedMs > SANTA_RUN_TTL_MS
    )
      throw new XpApiError('SANTA_SCORE_INVALID');
    const now = this.clock();
    return this.store.transaction(() => {
      const run = this.database
        .prepare(
          'SELECT * FROM xp_santa_runs WHERE guild_id=? AND user_id=? AND id=?',
        )
        .get(guildId, userId, id);
      if (!run || run.expires_at <= now)
        throw new XpApiError('SANTA_RUN_EXPIRED', 409);
      if (run.finished_at !== null) {
        if (run.elapsed_ms !== elapsedMs)
          throw new XpApiError('SANTA_SCORE_INVALID', 409);
      } else {
        if (
          now < run.started_at ||
          elapsedMs > now - run.started_at + CLOCK_TOLERANCE_MS
        )
          throw new XpApiError('SANTA_SCORE_INVALID');
        this.database
          .prepare(
            `UPDATE xp_santa_runs SET elapsed_ms=?,finished_at=?
            WHERE guild_id=? AND user_id=? AND id=?`,
          )
          .run(elapsedMs, now, guildId, userId, id);
        this.database
          .prepare(
            `INSERT INTO xp_santa_bests(guild_id,user_id,elapsed_ms,achieved_at)
            VALUES(?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
            elapsed_ms=excluded.elapsed_ms,achieved_at=excluded.achieved_at
            WHERE excluded.elapsed_ms>xp_santa_bests.elapsed_ms`,
          )
          .run(guildId, userId, elapsedMs, now);
      }
      return this.rankings(guildId, userId);
    });
  }

  rankings(guildId, userId) {
    const items = this.database
      .prepare(
        `SELECT s.user_id AS userId,s.elapsed_ms AS elapsedMs
        ${activeScores}
        ORDER BY s.elapsed_ms DESC,s.achieved_at,s.user_id LIMIT 20`,
      )
      .all(guildId)
      .map((row) => ({ ...row }));
    for (const [index, item] of items.entries()) {
      const previous = items[index - 1];
      item.rank =
        previous?.elapsedMs === item.elapsedMs ? previous.rank : index + 1;
    }
    const own = this.database
      .prepare(
        `SELECT s.user_id AS userId,s.elapsed_ms AS elapsedMs
        ${activeScores} AND s.user_id=?`,
      )
      .get(guildId, userId);
    if (own) {
      own.rank = this.database
        .prepare(`SELECT COUNT(*)+1 AS rank ${activeScores} AND s.elapsed_ms>?`)
        .get(guildId, own.elapsedMs).rank;
    }
    return { items, own: own ? { ...own } : null };
  }
}
