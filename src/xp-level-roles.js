import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { assertSafeShopRole } from './xp-role-policy.js';
import {
  SANTA_REWARD_ROLE_ID,
  completeSantaRoleDelivery,
  pendingSantaRewardRoleIds,
} from './xp-santa.js';
import {
  completeQuizRoleDelivery,
  pendingQuizRewardRoleIds,
  quizRewardRoleIds,
} from './xp-quiz.js';
import {
  forumRoleDesired,
  isForumRewardRole,
  memberForumRoleIds,
} from './xp-forum-rewards.js';

const pendingStates = "state IN ('pending','processing','review')";
export function pendingLevelRoleIds(store, guildId, userId = null) {
  const ids = store.database
    .prepare(
      `SELECT role_ids_json FROM xp_jobs WHERE guild_id = ? AND kind = 'levelrole'
     AND ${pendingStates} ${userId === null ? '' : 'AND user_id = ?'}`,
    )
    .all(...(userId === null ? [guildId] : [guildId, userId]))
    .flatMap((row) => JSON.parse(row.role_ids_json));
  if (userId === null) {
    const sweep = store.database
      .prepare(
        'SELECT role_ids_json FROM xp_level_role_sweeps WHERE guild_id=? AND active=1',
      )
      .get(guildId);
    if (sweep) ids.push(...JSON.parse(sweep.role_ids_json));
  }
  return ids;
}

export function enqueueLevelRoles(
  store,
  guildId,
  userId,
  timestamp,
  roleIds = [],
  delayMs = 0,
) {
  const member = store.member(guildId, userId);
  if (!member?.active) return;
  const config = store.settings(guildId, 'levelroles').value;
  const ids = [
    ...new Set([
      ...roleIds,
      ...(config.enabled ? config.rules.map((rule) => rule.roleId) : []),
      ...memberForumRoleIds(store, guildId, userId),
      ...pendingQuizRewardRoleIds(store, guildId, userId),
      ...pendingSantaRewardRoleIds(store, guildId, userId),
      ...pendingLevelRoleIds(store, guildId, userId),
    ]),
  ];
  if (!ids.length) return;
  const pending = store.database
    .prepare(
      `SELECT id FROM xp_jobs WHERE guild_id=? AND user_id=? AND kind='levelrole'
     AND state IN ('pending','review') AND generation=? ORDER BY id LIMIT 1`,
    )
    .get(guildId, userId, member.generation);
  if (pending) {
    store.database
      .prepare(
        `UPDATE xp_jobs SET role_ids_json=?, reset_version=?, state='pending', attempts=0,
       available_at=CASE WHEN ? > 0 THEN ? ELSE ? END,
       error_code=NULL WHERE id=?`,
      )
      .run(
        JSON.stringify(ids),
        member.reset_version,
        delayMs,
        timestamp + delayMs,
        timestamp,
        pending.id,
      );
  } else {
    store.database
      .prepare(
        `INSERT INTO xp_jobs (guild_id,user_id,kind,generation,reset_version,state,available_at,created_at,role_ids_json)
       VALUES (?,?,'levelrole',?,?,'pending',?,?,?)`,
      )
      .run(
        guildId,
        userId,
        member.generation,
        member.reset_version,
        timestamp + delayMs,
        timestamp,
        JSON.stringify(ids),
      );
  }
}

export function scheduleLevelRoleSync(store, guildId, roleIds = []) {
  const sweep = store.database
    .prepare('SELECT * FROM xp_level_role_sweeps WHERE guild_id=?')
    .get(guildId);
  const ids = [
    ...new Set([
      ...roleIds,
      ...store
        .settings(guildId, 'levelroles')
        .value.rules.map((rule) => rule.roleId),
      ...(sweep?.active ? JSON.parse(sweep.role_ids_json) : []),
      ...pendingLevelRoleIds(store, guildId),
    ]),
  ];
  if (!ids.length) return;
  store.database
    .prepare(
      `INSERT INTO xp_level_role_sweeps (guild_id,role_ids_json) VALUES (?,?)
     ON CONFLICT(guild_id) DO UPDATE SET after_user_id='',active=1,role_ids_json=excluded.role_ids_json`,
    )
    .run(guildId, JSON.stringify(ids));
}

export function sweepLevelRoles(economy) {
  const { store, guildId } = economy;
  store.transaction(() => {
    const sweep = store.database
      .prepare(
        'SELECT * FROM xp_level_role_sweeps WHERE guild_id=? AND active=1',
      )
      .get(guildId);
    if (!sweep) return;
    const rows = store.database
      .prepare(
        'SELECT user_id FROM xp_members WHERE guild_id=? AND active=1 AND user_id>? ORDER BY user_id LIMIT 50',
      )
      .all(guildId, sweep.after_user_id);
    for (const row of rows)
      enqueueLevelRoles(
        store,
        guildId,
        row.user_id,
        economy.clock(),
        JSON.parse(sweep.role_ids_json),
      );
    store.database
      .prepare(
        'UPDATE xp_level_role_sweeps SET after_user_id=?,active=? WHERE guild_id=?',
      )
      .run(
        rows.at(-1)?.user_id ?? sweep.after_user_id,
        Number(rows.length === 50),
        guildId,
      );
  });
}

export async function runLevelRoleJob(economy, job) {
  const { store, guildId, discord } = economy;
  const defer = () =>
    store.database
      .prepare(
        `UPDATE xp_jobs SET state='pending',attempts=attempts-1,claim_token=NULL,claimed_until=NULL,available_at=?
     WHERE id=? AND state='processing' AND claim_token=?`,
      )
      .run(economy.clock(), job.id, job.claim_token);
  if (economy.activeGames.has(job.user_id)) {
    defer();
    return;
  }
  let code = null;
  let retryAfterMs = 0;
  let superseded = false;
  try {
    let member = await economy.trusted(job.user_id);
    if (economy.activeGames.has(job.user_id)) {
      defer();
      return;
    }
    const roles = await discord.roles();
    const settings = store.settings(guildId, 'levelroles');
    const forumVersion = store.settings(guildId, 'forumrewards').version;
    const quizRoles = new Set(quizRewardRoleIds(store, guildId, job.user_id));
    const pendingQuizRoles = new Set(
      pendingQuizRewardRoleIds(store, guildId, job.user_id),
    );
    const pendingSantaRoles = new Set(
      pendingSantaRewardRoleIds(store, guildId, job.user_id),
    );
    const guard = () => {
      economy.assertAvailable();
      economy.assertGeneration(member, job);
      if (
        economy.activeGames.has(job.user_id) ||
        store.settings(guildId, 'levelroles').version !== settings.version ||
        store.settings(guildId, 'forumrewards').version !== forumVersion
      ) {
        superseded = true;
        throw new XpError('LEVEL_ROLE_STALE');
      }
      const current = store.database
        .prepare(
          "SELECT 1 FROM xp_jobs WHERE id=? AND state='processing' AND claim_token=? AND claimed_until>?",
        )
        .get(job.id, job.claim_token, economy.clock());
      if (!current) throw new XpError('JOB_CONFLICT');
    };
    for (const roleId of JSON.parse(job.role_ids_json)) {
      guard();
      const quizRole = quizRoles.has(roleId);
      const santaRole = roleId === SANTA_REWARD_ROLE_ID;
      const rewardRole = quizRole || santaRole;
      if (
        rewardRole &&
        !pendingQuizRoles.has(roleId) &&
        !pendingSantaRoles.has(roleId)
      )
        continue;
      const role = roles.find((item) => item.id === roleId);
      const rule =
        settings.value.enabled &&
        settings.value.rules.find((item) => item.roleId === roleId);
      const forumRole = isForumRewardRole(store, guildId, roleId);
      const desired = () => {
        if (rewardRole) return true;
        if (forumRole)
          return forumRoleDesired(store, guildId, job.user_id, roleId);
        const level = store.profile(guildId, job.user_id).level;
        return Boolean(
          rule &&
          level >= rule.fromLevel &&
          (rule.removeLevel === null || level < rule.removeLevel),
        );
      };
      const shouldHave = desired();
      if (member.roleIds.includes(roleId) === shouldHave) {
        if (quizRole)
          completeQuizRoleDelivery(store, guildId, job.user_id, roleId);
        if (santaRole)
          completeSantaRoleDelivery(store, guildId, job.user_id, roleId);
        continue;
      }
      if (!role && !shouldHave) continue;
      assertSafeShopRole(role, guildId, store);
      if (
        store.database
          .prepare('SELECT 1 FROM xp_products WHERE guild_id=? AND role_id=?')
          .get(guildId, roleId)
      )
        throw new XpError('LEVEL_ROLE_CONFLICT');
      const expected = {
        joinedAt: member.joinedAt,
        role,
        guard: () => {
          guard();
          if (desired() !== shouldHave) {
            superseded = true;
            throw new XpError('LEVEL_ROLE_STALE');
          }
        },
      };
      expected.guard();
      if (shouldHave) await discord.addRole(job.user_id, roleId, expected);
      else await discord.removeRole(job.user_id, roleId, expected);
      if (rewardRole) {
        guard();
        if (quizRole)
          completeQuizRoleDelivery(store, guildId, job.user_id, roleId);
        if (santaRole)
          completeSantaRoleDelivery(store, guildId, job.user_id, roleId);
      }
      member = await economy.trusted(job.user_id);
      guard();
      if (member.roleIds.includes(roleId) !== desired())
        throw new XpError('LEVEL_ROLE_STALE');
      defer();
      return;
    }
  } catch (error) {
    if (superseded && error.code === 'LEVEL_ROLE_STALE') {
      defer();
      return;
    }
    code = error instanceof XpError ? error.code : 'DISCORD_UNAVAILABLE';
    if (Number.isFinite(error.retryAfter))
      retryAfterMs = Math.min(
        86400000,
        Math.max(0, Math.ceil(error.retryAfter)),
      );
    recordXpDiagnostic(
      store,
      economy.guildId,
      {
        source: 'levelrole',
        code: 'LEVEL_ROLE_SYNC_FAILED',
        level: error instanceof XpError ? 'warning' : 'error',
        jobId: job.id,
        userId: job.user_id,
        attempt: job.attempts,
      },
      error,
    );
  }
  if (!economy.closed) {
    try {
      store.finishJob(
        job.id,
        job.claim_token,
        economy.clock(),
        code,
        retryAfterMs,
      );
    } catch (error) {
      if (!(error instanceof XpError && error.code === 'JOB_CONFLICT'))
        throw error;
    }
  }
}
