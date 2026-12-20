import { XpApiError } from './xp-api-errors.js';
import { enqueueLevelRoles } from './xp-level-roles.js';
import { hasCompletedQuiz } from './xp-quiz.js';
import { randomBytes, randomInt } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { XP_KO } from './xp-locale-ko.js';
import {
  SANTA_MAX_TICKS,
  SANTA_REPLAY_RETENTION_MS,
  SANTA_REVIEW_CHANNEL_ID,
  SANTA_REVIEW_GUILD_ID,
  readSantaReplay,
  santaReplaySignals,
  santaReplayReport,
} from './xp-santa-replay.js';

export const SANTA_RUN_TTL_MS = 24 * 60 * 60 * 1000;
export const SANTA_RULES_VERSION = 4;
export const SANTA_SUCCESS_MS = 120000;
export const SANTA_REWARD_XP = 1225;
export const SANTA_REWARD_ROLE_ID = '1583495223873376358';
const CLOCK_TOLERANCE_MS = 1000;
const activeScores = `
  FROM xp_santa_bests s JOIN xp_members m USING(guild_id,user_id)
  WHERE s.guild_id=? AND m.active=1`;

export function pendingSantaRewardRoleIds(store, guildId, userId) {
  return store.database
    .prepare(
      'SELECT 1 FROM xp_santa_rewards WHERE guild_id=? AND user_id=? AND role_pending=1',
    )
    .get(guildId, userId)
    ? [SANTA_REWARD_ROLE_ID]
    : [];
}

export function completeSantaRoleDelivery(store, guildId, userId, roleId) {
  if (roleId !== SANTA_REWARD_ROLE_ID) return;
  store.database
    .prepare(
      'UPDATE xp_santa_rewards SET role_pending=0 WHERE guild_id=? AND user_id=?',
    )
    .run(guildId, userId);
}

export class XpSantaGame {
  constructor({ store, clock = Date.now, logs }) {
    this.store = store;
    this.database = store.database;
    this.clock = clock;
    this.logs = logs;
  }

  start(guildId, userId, id) {
    this.assertEligible(guildId, userId);
    const now = this.clock();
    return this.store.transaction(() => {
      const current = this.database
        .prepare('SELECT * FROM xp_santa_runs WHERE guild_id=? AND user_id=?')
        .get(guildId, userId);
      if (current?.id === id) {
        if (current.expires_at <= now || current.finished_at !== null)
          throw new XpApiError('SANTA_RUN_EXPIRED', 409);
        if (current.seed === null)
          throw new XpApiError('SANTA_RULES_CHANGED', 409);
        return { id, seed: current.seed };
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
          INSERT INTO xp_santa_runs(guild_id,user_id,id,started_at,expires_at,seed)
          VALUES(?,?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET
          id=excluded.id,started_at=excluded.started_at,expires_at=excluded.expires_at,
          seed=excluded.seed,elapsed_ms=NULL,finished_at=NULL`,
        )
        .run(
          guildId,
          userId,
          id,
          now,
          now + SANTA_RUN_TTL_MS,
          randomInt(0x100000000),
        );
      this.database
        .prepare(
          `INSERT INTO xp_santa_attempts(guild_id,user_id,count) VALUES(?,?,1)
          ON CONFLICT(guild_id,user_id) DO UPDATE SET count=count+1`,
        )
        .run(guildId, userId);
      return {
        id,
        seed: this.database
          .prepare(
            'SELECT seed FROM xp_santa_runs WHERE guild_id=? AND user_id=?',
          )
          .get(guildId, userId).seed,
      };
    });
  }

  finish(guildId, userId, id, elapsedMs, replay) {
    if (
      !Number.isSafeInteger(elapsedMs) ||
      elapsedMs < 0 ||
      elapsedMs > (SANTA_MAX_TICKS * 1000) / 60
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
      this.assertEligible(guildId, userId);
      if (run.seed === null) throw new XpApiError('SANTA_RULES_CHANGED', 409);
      const recorded = readSantaReplay(replay, elapsedMs);
      if (run.finished_at !== null) {
        if (run.elapsed_ms !== elapsedMs)
          throw new XpApiError('SANTA_SCORE_INVALID', 409);
        const previous = this.database
          .prepare(
            'SELECT input_hash FROM xp_santa_replays WHERE guild_id=? AND user_id=? AND run_id=?',
          )
          .get(guildId, userId, id);
        if (!previous || previous.input_hash !== recorded.hash)
          throw new XpApiError('SANTA_REPLAY_INVALID', 409);
      } else {
        if (
          now < run.started_at ||
          elapsedMs > now - run.started_at + CLOCK_TOLERANCE_MS
        )
          throw new XpApiError('SANTA_SCORE_INVALID');
        const replayId = randomBytes(16).toString('hex');
        const attempts =
          this.database
            .prepare(
              'SELECT count FROM xp_santa_attempts WHERE guild_id=? AND user_id=?',
            )
            .get(guildId, userId)?.count ?? 0;
        const identicalRuns = this.database
          .prepare(
            'SELECT COUNT(*) AS n FROM xp_santa_replays WHERE guild_id=? AND user_id=? AND input_hash=? AND expires_at>?',
          )
          .get(guildId, userId, recorded.hash, now).n;
        const signals = santaReplaySignals(
          recorded.events,
          elapsedMs,
          identicalRuns,
        );
        this.database
          .prepare(
            `
          INSERT INTO xp_santa_replays
            (id,guild_id,user_id,run_id,seed,rules_version,ticks,elapsed_ms,input_gzip,
             input_hash,signals_json,attempts,created_at,expires_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `,
          )
          .run(
            replayId,
            guildId,
            userId,
            id,
            run.seed,
            SANTA_RULES_VERSION,
            recorded.ticks,
            elapsedMs,
            recorded.compressed,
            recorded.hash,
            JSON.stringify(signals),
            attempts,
            now,
            now + SANTA_REPLAY_RETENTION_MS,
          );
        if (signals.length && guildId === SANTA_REVIEW_GUILD_ID)
          this.logs.enqueueChannel(
            'quiz',
            `santa-review:${replayId}`,
            SANTA_REVIEW_CHANNEL_ID,
            santaReplayReport({
              userId,
              elapsedMs,
              attempts,
              signals,
              id: replayId,
            }),
          );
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
        if (elapsedMs >= SANTA_SUCCESS_MS) {
          const claim = this.database
            .prepare(
              `INSERT INTO xp_santa_rewards(guild_id,user_id,run_id,awarded_at,replay_id)
              VALUES(?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO NOTHING`,
            )
            .run(guildId, userId, id, now, replayId);
          if (claim.changes) {
            this.store.applyXp(guildId, userId, SANTA_REWARD_XP * 1000, {
              key: 'santa:first-success',
              kind: 'santa_reward',
              timestamp: now,
            });
            enqueueLevelRoles(this.store, guildId, userId, now, [
              SANTA_REWARD_ROLE_ID,
            ]);
            this.database
              .prepare(
                `INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at)
                VALUES(?,?,'santa.reward',?,?)`,
              )
              .run(
                guildId,
                userId,
                JSON.stringify({
                  amountXp: SANTA_REWARD_XP,
                  roleIds: [SANTA_REWARD_ROLE_ID],
                  runId: id,
                }),
                now,
              );
            this.logs.enqueue('quiz', `santa:${userId}`, 'santaReward', {
              userId,
              amountXp: SANTA_REWARD_XP,
              rewardRoleIds: [SANTA_REWARD_ROLE_ID],
              attempts: this.database
                .prepare(
                  `SELECT COALESCE((SELECT count FROM xp_santa_attempts
                  WHERE guild_id=? AND user_id=?),0) AS count`,
                )
                .get(guildId, userId).count,
              reason: 'SANTA_ROLE_QUEUED',
            });
          }
        }
      }
      const claim =
        elapsedMs >= SANTA_SUCCESS_MS
          ? this.database
              .prepare(
                'SELECT run_id,role_pending FROM xp_santa_rewards WHERE guild_id=? AND user_id=?',
              )
              .get(guildId, userId)
          : null;
      if (claim?.role_pending && claim.run_id === id) {
        const queued = this.database
          .prepare(
            `SELECT 1 FROM xp_jobs WHERE guild_id=? AND user_id=? AND kind='levelrole'
            AND state IN ('pending','processing')`,
          )
          .get(guildId, userId);
        if (!queued)
          enqueueLevelRoles(this.store, guildId, userId, now, [
            SANTA_REWARD_ROLE_ID,
          ]);
      }
      return {
        ...this.rankings(guildId, userId),
        reward: claim
          ? {
              state: claim.run_id === id ? 'awarded' : 'already',
              xp: SANTA_REWARD_XP,
              roleId: SANTA_REWARD_ROLE_ID,
              rolePending: Boolean(claim.role_pending),
            }
          : null,
      };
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

  assertEligible(guildId, userId) {
    if (!hasCompletedQuiz(this.store, guildId, userId))
      throw new XpApiError('SANTA_QUIZ_REQUIRED', 403);
  }

  cleanup() {
    this.database
      .prepare(
        `DELETE FROM xp_santa_replays WHERE id IN
      (SELECT id FROM xp_santa_replays WHERE expires_at<=? ORDER BY expires_at LIMIT 100)`,
      )
      .run(this.clock());
  }

  replay(guildId, id) {
    const row = this.database
      .prepare(
        'SELECT * FROM xp_santa_replays WHERE guild_id=? AND id=? AND expires_at>?',
      )
      .get(guildId, id, this.clock());
    if (!row) throw new XpApiError('SANTA_REPLAY_EXPIRED', 410);
    return {
      id: row.id,
      userId: row.user_id,
      seed: row.seed,
      rulesVersion: row.rules_version,
      ticks: row.ticks,
      elapsedMs: row.elapsed_ms,
      input: Buffer.from(row.input_gzip).toString('base64url'),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      attempts: row.attempts,
      signals: JSON.parse(row.signals_json).map(
        (signal) => XP_KO.santaReview.reasons[signal],
      ),
    };
  }
}
