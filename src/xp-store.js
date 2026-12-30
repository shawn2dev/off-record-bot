import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertXpSchema, migrateXpDatabase } from './xp-migrations.js';
import { XpError } from './xp-errors.js';
import { assertSafeShopRole } from './xp-role-policy.js';
import {
  forumRewardRoleIds,
  stampForumRewardSettings,
} from './xp-forum-rewards.js';
import {
  enqueueLevelRoles,
  pendingLevelRoleIds,
  scheduleLevelRoleSync,
} from './xp-level-roles.js';
import {
  CASINO_BAN_ROLE_ID,
  XP_GAMES,
  unifiedSlotSettings,
} from './xp-games.js';
import { memberIds, withMemberNames } from './xp-member-names.js';
import {
  canManageXpSettings,
  defaultXpSettings,
  validateXpSettings,
  XP_OWNER_ID,
} from './xp-settings.js';
import {
  ATTENDANCE_RANKING_SQL,
  CURRENT_ATTENDANCE_RANKING_SQL,
} from './xp-attendance.js';
import {
  advanceVoice,
  roundXpMilli,
  dayKey,
  levelProgress,
  xpForLevel,
  splitVoiceDays,
  statsPeriod,
  XP_SETTINGS,
} from './xp.js';
import { cancelMemberPvp } from './xp-pvp.js';
import { cancelMemberRps } from './xp-rps.js';
import { quizRewardRoleIds, quizSettingsAudit } from './xp-quiz.js';
import { SANTA_REWARD_ROLE_ID } from './xp-santa.js';
import { archiveXpHistory, HISTORY_BATCH_INTERVAL_MS } from './xp-history.js';
import { validatePersonalRoleRegistration } from './xp-personal-roles.js';

// Rapid level changes (e.g. consecutive games) collapse into one nickname/role update.
export const LEVEL_JOB_DELAY_MS = 20000;
export { HISTORY_RETENTION_MS } from './xp-history.js';

export class XpStore {
  constructor(filename) {
    if (filename !== ':memory:')
      mkdirSync(dirname(filename), { recursive: true });
    this.database = new DatabaseSync(filename);
    this.transactionDepth = 0;
    this.attendanceCache = null;
    this.activityMembers = new Map();
    this.activityPolicyChangedAt = new Map();
    this.activityRoleRevision = 0;
    this.missingActivityRoles = new Set();
    this.gameReservations = new Map();
    this.closed = false;
    this.levelJobDelayMs = LEVEL_JOB_DELAY_MS;
    this.lastHistoryPrune = -Infinity;
    try {
      assertXpSchema(this.database);
      this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS xp_members (
        guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        xp_milli INTEGER NOT NULL DEFAULT 0 CHECK (xp_milli >= 0),
        messages INTEGER NOT NULL DEFAULT 0, voice_ms INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER, active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (guild_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS xp_rank ON xp_members (guild_id, active, xp_milli DESC);
      CREATE TABLE IF NOT EXISTS xp_daily (
        guild_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL,
        xp_milli INTEGER NOT NULL DEFAULT 0, messages INTEGER NOT NULL DEFAULT 0,
        voice_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, user_id, day)
      );
      CREATE INDEX IF NOT EXISTS xp_daily_period ON xp_daily (guild_id, day);
      CREATE TABLE IF NOT EXISTS xp_messages (
        message_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS xp_messages_timestamp ON xp_messages (timestamp);
      CREATE TABLE IF NOT EXISTS xp_attendance (
        guild_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL,
        PRIMARY KEY (guild_id, user_id, day)
      );
      CREATE TABLE IF NOT EXISTS xp_voice (
        guild_id TEXT NOT NULL, user_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL,
        weighted_ms REAL NOT NULL, multiplier REAL NOT NULL,
        PRIMARY KEY (guild_id, user_id)
      );
    `);
      migrateXpDatabase(this.database, (member, balance, timestamp) => {
        if (
          member.active &&
          this.progress(member.guild_id, member.xp_milli).level !==
            this.progress(member.guild_id, balance).level
        )
          this.enqueueNickname(member.guild_id, member.user_id, timestamp);
      });
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  transaction(action, actorId = this.xpActor) {
    const depth = this.transactionDepth;
    const previousActor = this.xpActor;
    const savepoint = `xp_transaction_${depth}`;
    this.database.exec(depth ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth += 1;
    this.xpActor = actorId;
    try {
      const result = action();
      if (result && typeof result.then === 'function') {
        throw new TypeError('XP transactions must be synchronous.');
      }
      this.database.exec(depth ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.attendanceCache = null;
      this.database.exec(
        depth ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK',
      );
      throw error;
    } finally {
      this.transactionDepth = depth;
      this.xpActor = previousActor;
    }
  }

  rememberMemberNames(guildId, members, timestamp = Date.now()) {
    if (!Number.isSafeInteger(timestamp))
      throw new TypeError('Member name timestamps must be safe integers.');
    const statement = this.database.prepare(`
      INSERT INTO xp_member_names (guild_id, user_id, display_name, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET
        display_name = excluded.display_name, updated_at = excluded.updated_at
      WHERE excluded.updated_at >= xp_member_names.updated_at
        AND excluded.display_name != xp_member_names.display_name
    `);
    this.transaction(
      () => {
        for (const member of members) {
          if (
            typeof member.userId !== 'string' ||
            !member.userId ||
            typeof member.displayName !== 'string' ||
            !member.displayName
          )
            throw new TypeError(
              'Member names require an identifier and a display name.',
            );
          statement.run(guildId, member.userId, member.displayName, timestamp);
        }
      },
      this.xpActor,
      false,
    );
  }

  memberNames(guildId, userIds) {
    const ids = [...new Set(userIds)];
    if (!ids.length) return {};
    const rows = this.database
      .prepare(
        `
      SELECT user_id AS userId, display_name AS displayName FROM xp_member_names
      WHERE guild_id = ? AND user_id IN (${ids.map(() => '?').join(',')})
    `,
      )
      .all(guildId, ...ids);
    return Object.fromEntries(rows.map((row) => [row.userId, row.displayName]));
  }

  withMemberNames(guildId, value) {
    return withMemberNames(value, this.memberNames(guildId, memberIds(value)));
  }

  settings(guildId, section) {
    const fallback = defaultXpSettings(section);
    const row = this.database
      .prepare(
        'SELECT version, value_json FROM xp_settings WHERE guild_id = ? AND section = ?',
      )
      .get(guildId, section);
    const value = row ? JSON.parse(row.value_json) : fallback;
    if (section === 'personalroles') {
      if (!Object.hasOwn(value, 'shop')) value.shop = fallback.shop;
      if (value.shop)
        for (const key of [
          'quotaMaxRecipients',
          'channelMinRecipients',
          'creationCostXp',
          'creationEnabled',
        ])
          if (!Object.hasOwn(value.shop, key))
            value.shop[key] = fallback.shop[key];
      value.owners = value.owners.map((owner) => ({
        hasDedicatedChannel: false,
        dedicatedChannelId: null,
        welcomeMessage: '',
        ...owner,
      }));
    }
    if (section === 'sanctions' && !Object.hasOwn(value, 'verbalCheckRoles'))
      value.verbalCheckRoles = fallback.verbalCheckRoles;
    if (
      section === 'sanctions' &&
      !Object.hasOwn(value.commandRoles, 'timeout')
    )
      value.commandRoles.timeout = fallback.commandRoles.timeout;
    if (section === 'activity' && !Object.hasOwn(value, 'excludedRoleIds'))
      value.excludedRoleIds = [];
    if (
      section === 'activity' &&
      !Object.hasOwn(value, 'voiceMuteReductionPercent')
    )
      value.voiceMuteReductionPercent = fallback.voiceMuteReductionPercent;
    if (section === 'activity' && !Object.hasOwn(value, 'levelTips'))
      value.levelTips = fallback.levelTips;
    if (section === 'logs') {
      for (const kind of Object.keys(fallback))
        if (!Object.hasOwn(value, kind)) value[kind] = fallback[kind];
    }
    if (section === 'quiz' && !Object.hasOwn(value, 'ending'))
      value.ending = fallback.ending;
    if (section === 'quiz' && !Object.hasOwn(value, 'showEndingForCompleted'))
      value.showEndingForCompleted = fallback.showEndingForCompleted;
    if (section === 'games') {
      value.slots = unifiedSlotSettings(value.slots);
      for (const config of Object.values(value)) delete config.cooldownSeconds;
    }
    return {
      version: row?.version ?? 0,
      value,
    };
  }

  gameRecords(guildId, userId = null, period = null) {
    const conditions = ['guild_id = ?'];
    const values = [guildId];
    if (userId !== null) {
      conditions.push('user_id = ?');
      values.push(userId);
    }
    if (period !== null) {
      const { start, end } = statsPeriod(period.days, period.timestamp);
      conditions.push('created_at >= ? AND created_at < ?');
      values.push(start, end);
    }
    const rows = this.database
      .prepare(
        `
      SELECT game,SUM(roundCount) AS roundCount,SUM(wageredXp) AS wageredXp,
        SUM(payoutMilli) AS payoutMilli FROM (
        SELECT game,COUNT(*) AS roundCount,SUM(amount_xp) AS wageredXp,
          SUM(payout_milli) AS payoutMilli
        FROM xp_game_rounds WHERE ${conditions.join(' AND ')} GROUP BY game
        UNION ALL
        SELECT game,round_count,wagered_xp,payout_milli FROM xp_game_summary
        WHERE ${period === null ? `guild_id=?${userId === null ? '' : ' AND user_id=?'}` : '0'}
      ) GROUP BY game
    `,
      )
      .all(
        ...values,
        ...(period === null
          ? [guildId, ...(userId === null ? [] : [userId])]
          : []),
      );
    const metrics = ({ roundCount, wageredXp, payoutMilli }) => {
      const wageredMilli = wageredXp * 1000;
      const netMilli = payoutMilli - wageredMilli;
      if (
        ![roundCount, wageredMilli, payoutMilli, netMilli].every(
          Number.isSafeInteger,
        ) ||
        roundCount < 0 ||
        wageredMilli < 0 ||
        payoutMilli < 0
      )
        throw new XpError('INVALID_GAME_RECORDS');
      const payoutXp = Number((BigInt(payoutMilli) + 500n) / 1000n);
      const netXp = payoutXp - wageredXp;
      return {
        roundCount,
        wageredXp,
        payoutXp,
        netXp,
        profitRate: wageredXp === 0 ? 0 : (netXp / wageredXp) * 100,
      };
    };
    const empty = { roundCount: 0, wageredXp: 0, payoutMilli: 0 };
    const totals = rows.reduce(
      (sum, row) => ({
        roundCount: sum.roundCount + row.roundCount,
        wageredXp: sum.wageredXp + row.wageredXp,
        payoutMilli: sum.payoutMilli + row.payoutMilli,
      }),
      empty,
    );
    return {
      total: metrics(totals),
      games: XP_GAMES.map((game) => ({
        game,
        ...metrics(rows.find((row) => row.game === game) ?? empty),
      })),
    };
  }

  updateSettings(guildId, section, patch, expectedVersion, actor, timestamp) {
    let roleTransition;
    const result = this.transaction(() => {
      if (
        !actor ||
        typeof actor.userId !== 'string' ||
        !actor.userId ||
        !Number.isSafeInteger(timestamp) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0
      )
        throw new XpError('INVALID_SETTINGS');
      const current = this.settings(guildId, section);
      const access = this.settings(guildId, 'access').value;
      if (
        !canManageXpSettings(actor.userId, actor.roleIds ?? [], access, section)
      ) {
        throw new XpError('FORBIDDEN');
      }
      if (current.version !== expectedVersion)
        throw new XpError('SETTINGS_CONFLICT');
      let value = validateXpSettings(section, patch, current.value);
      if (section === 'shop') {
        const retained = new Set(value.categories.map(({ id }) => id));
        const removed = current.value.categories
          .filter(({ id }) => !retained.has(id))
          .map(({ id }) => id);
        if (
          removed.length &&
          this.database
            .prepare(
              `SELECT 1 FROM xp_products WHERE guild_id = ?
              AND category_id IN (${removed.map(() => '?').join(',')})
              AND removed_at IS NULL LIMIT 1`,
            )
            .get(guildId, ...removed)
        )
          throw new XpError('CATEGORY_NOT_EMPTY');
      }
      if (
        section === 'sanctions' &&
        [
          ...Object.values(value.commandRoles).flat(),
          ...value.verbalCheckRoles,
        ].some((id) => !actor.roles?.some((role) => role.id === id))
      )
        throw new XpError('SANCTION_ROLE_MISSING');
      if (
        (section === 'access' &&
          Object.hasOwn(value.adminRoles, CASINO_BAN_ROLE_ID)) ||
        (['raffle', 'casinoban'].includes(section) &&
          value.adminRoleIds.includes(CASINO_BAN_ROLE_ID))
      )
        throw new XpError('CASINO_BAN_ROLE_CONFLICT');
      const forumRoles = forumRewardRoleIds(this, guildId);
      const quizRoles = quizRewardRoleIds(this, guildId);
      const conflictingRoles =
        section === 'quiz'
          ? value.rewardRoleIds
          : section === 'levelroles'
            ? value.rules.map((rule) => rule.roleId)
            : section === 'forumrewards'
              ? [
                  ...value.adminRoleIds,
                  ...value.forums.flatMap((forum) =>
                    forum.tiers.map((tier) => tier.roleId),
                  ),
                ]
              : section === 'access'
                ? Object.keys(value.adminRoles)
                : ['raffle', 'casinoban'].includes(section)
                  ? value.adminRoleIds
                  : [];
      const personalRoleIds = this.settings(guildId, 'personalroles')
        .value.owners.flatMap((owner) => [
          owner.personalRoleId,
          owner.sharedRoleId,
        ])
        .filter(Boolean);
      if (conflictingRoles.some((roleId) => personalRoleIds.includes(roleId)))
        throw new XpError('PERSONAL_ROLE_CONFLICT');
      if (section === 'personalroles') {
        const roleIds = value.owners
          .flatMap((owner) => [owner.personalRoleId, owner.sharedRoleId])
          .filter(Boolean);
        if (roleIds.includes(SANTA_REWARD_ROLE_ID))
          throw new XpError('SANTA_ROLE_CONFLICT');
        validatePersonalRoleRegistration(
          this,
          guildId,
          value,
          actor.roles ?? [],
        );
      }
      if (conflictingRoles.includes(SANTA_REWARD_ROLE_ID))
        throw new XpError('SANTA_ROLE_CONFLICT');
      if (section === 'quiz') {
        for (const roleId of value.rewardRoleIds) {
          if (
            forumRoles.includes(roleId) ||
            this.settings(guildId, 'forumrewards').value.adminRoleIds.includes(
              roleId,
            ) ||
            this.settings(guildId, 'levelroles').value.rules.some(
              (rule) => rule.roleId === roleId,
            ) ||
            this.database
              .prepare(
                'SELECT 1 FROM xp_products WHERE guild_id=? AND role_id=?',
              )
              .get(guildId, roleId)
          )
            throw new XpError('QUIZ_ROLE_CONFLICT');
          assertSafeShopRole(
            actor.roles?.find((role) => role.id === roleId),
            guildId,
            this,
          );
        }
      }
      if (section === 'forumrewards') {
        if (value.adminRoleIds.some((roleId) => quizRoles.includes(roleId)))
          throw new XpError('QUIZ_ROLE_CONFLICT');
        value = stampForumRewardSettings(value, current.value, timestamp);
        const levelRoles = this.settings(guildId, 'levelroles').value.rules.map(
          (rule) => rule.roleId,
        );
        const adminRoles = [
          ...Object.keys(this.settings(guildId, 'access').value.adminRoles),
          ...this.settings(guildId, 'raffle').value.adminRoleIds,
          ...this.settings(guildId, 'casinoban').value.adminRoleIds,
        ];
        const previousRoles = current.value.forums.flatMap((forum) =>
          forum.tiers.map((tier) => tier.roleId),
        );
        for (const forum of value.forums)
          for (const tier of forum.tiers) {
            if (!tier.roleId) continue;
            if (quizRoles.includes(tier.roleId))
              throw new XpError('QUIZ_ROLE_CONFLICT');
            if (
              levelRoles.includes(tier.roleId) ||
              adminRoles.includes(tier.roleId) ||
              this.database
                .prepare(
                  'SELECT 1 FROM xp_products WHERE guild_id=? AND role_id=?',
                )
                .get(guildId, tier.roleId)
            )
              throw new XpError('FORUM_ROLE_CONFLICT');
            if (value.enabled || !previousRoles.includes(tier.roleId))
              assertSafeShopRole(
                actor.roles?.find((role) => role.id === tier.roleId),
                guildId,
                this,
              );
          }
        for (const roleId of value.adminRoleIds)
          if (actor.roles && !actor.roles.some((role) => role.id === roleId))
            throw Object.assign(new XpError('ADMIN_ROLE_MISSING'), {
              roleName: roleId,
            });
      }
      if (section === 'levelroles') {
        for (const rule of value.rules) {
          if (quizRoles.includes(rule.roleId))
            throw new XpError('QUIZ_ROLE_CONFLICT');
          if (forumRoles.includes(rule.roleId))
            throw new XpError('FORUM_ROLE_CONFLICT');
          if (
            value.enabled ||
            !current.value.rules.some((old) => old.roleId === rule.roleId)
          )
            assertSafeShopRole(
              actor.roles?.find((role) => role.id === rule.roleId),
              guildId,
              this,
            );
          if (
            this.database
              .prepare(
                'SELECT 1 FROM xp_products WHERE guild_id=? AND role_id=?',
              )
              .get(guildId, rule.roleId)
          )
            throw new XpError('LEVEL_ROLE_CONFLICT');
        }
      }
      if (
        section === 'activity' &&
        (current.value.excludedRoleIds.length !==
          value.excludedRoleIds.length ||
          current.value.excludedRoleIds.some(
            (id) => !value.excludedRoleIds.includes(id),
          ))
      )
        roleTransition = {
          before: current.value.excludedRoleIds,
          after: value.excludedRoleIds,
        };
      if (['access', 'raffle', 'casinoban'].includes(section)) {
        const roleIds =
          section === 'access'
            ? Object.keys(value.adminRoles)
            : value.adminRoleIds;
        for (const roleId of roleIds) {
          if (quizRoles.includes(roleId))
            throw new XpError('QUIZ_ROLE_CONFLICT');
          if (forumRoles.includes(roleId))
            throw new XpError('FORUM_ROLE_CONFLICT');
          if (
            this.settings(guildId, 'levelroles').value.rules.some(
              (rule) => rule.roleId === roleId,
            ) ||
            pendingLevelRoleIds(this, guildId).includes(roleId)
          )
            throw new XpError('LEVEL_ROLE_CONFLICT');
          const role = actor.roles?.find((item) => item.id === roleId);
          if (
            this.database
              .prepare(
                'SELECT 1 FROM xp_products WHERE guild_id = ? AND role_id = ? LIMIT 1',
              )
              .get(guildId, roleId)
          ) {
            throw Object.assign(new XpError('ADMIN_ROLE_PRODUCT'), {
              roleName: role?.name ?? roleId,
            });
          }
          if (actor.roles && !role) {
            throw Object.assign(new XpError('ADMIN_ROLE_MISSING'), {
              roleName: roleId,
            });
          }
        }
      }
      if (
        section === 'activity' &&
        (current.value.voiceXp !== value.voiceXp ||
          current.value.voiceMuteReductionPercent !==
            value.voiceMuteReductionPercent ||
          roleTransition)
      ) {
        const sessions = this.database
          .prepare('SELECT user_id FROM xp_voice WHERE guild_id = ?')
          .all(guildId);
        for (const { user_id: userId } of sessions) {
          const settled = this.settle(this.session(guildId, userId), timestamp);
          if (
            roleTransition &&
            this.activityRoleStatus(guildId, userId, roleTransition.before) !==
              this.activityRoleStatus(guildId, userId, roleTransition.after)
          ) {
            settled.elapsedMs = 0;
            settled.weightedMs = 0;
          }
          this.saveSession(settled);
        }
      }
      const version = current.version + 1;
      this.database
        .prepare(
          `
        INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, section) DO UPDATE SET version = excluded.version,
          value_json = excluded.value_json, updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
      `,
        )
        .run(
          guildId,
          section,
          version,
          JSON.stringify(value),
          timestamp,
          actor.userId,
        );
      if (section === 'forumrewards') {
        const users = this.database
          .prepare(
            'SELECT DISTINCT user_id FROM xp_forum_rewards WHERE guild_id = ? AND role_id IS NOT NULL AND revoked_at IS NULL',
          )
          .all(guildId);
        for (const { user_id: userId } of users)
          enqueueLevelRoles(this, guildId, userId, timestamp);
      }
      if (section === 'levelroles')
        scheduleLevelRoleSync(
          this,
          guildId,
          current.value.rules.map((rule) => rule.roleId),
        );
      if (
        section === 'nickname' ||
        (section === 'activity' &&
          Object.keys(value.levelFormula).some(
            (key) =>
              value.levelFormula[key] !== current.value.levelFormula[key],
          ))
      )
        this.database
          .prepare(
            `
        INSERT INTO xp_nickname_sweeps (guild_id) VALUES (?)
        ON CONFLICT (guild_id) DO UPDATE SET after_user_id = '', active = 1
      `,
          )
          .run(guildId);
      this.database
        .prepare(
          `
        INSERT INTO xp_audit (guild_id, actor_id, action, details_json, created_at)
        VALUES (?, ?, 'settings', ?, ?)
      `,
        )
        .run(
          guildId,
          actor.userId,
          JSON.stringify({
            section,
            before:
              section === 'quiz'
                ? quizSettingsAudit(current.value)
                : current.value,
            after: section === 'quiz' ? quizSettingsAudit(value) : value,
            version,
          }),
          timestamp,
        );
      return { version, value };
    });
    if (roleTransition) {
      this.activityPolicyChangedAt.set(guildId, timestamp);
      for (const entry of this.activityMembers.values())
        if (
          entry.guildId === guildId &&
          this.activityRoleStatus(
            guildId,
            entry.userId,
            roleTransition.before,
          ) !==
            this.activityRoleStatus(guildId, entry.userId, roleTransition.after)
        )
          entry.eligibleSince = timestamp;
    }
    return result;
  }

  memberRoleRevision(guildId, userId) {
    return this.activityMembers.get(`${guildId}:${userId}`)?.revision ?? 0;
  }

  activityRoleStatus(
    guildId,
    userId,
    excludedRoleIds = this.settings(guildId, 'activity').value.excludedRoleIds,
  ) {
    if (!excludedRoleIds.length) return 'allowed';
    const entry = this.activityMembers.get(`${guildId}:${userId}`);
    if (!entry) return 'unknown';
    return excludedRoleIds.some((id) => entry.roleIds.includes(id))
      ? 'excluded'
      : 'allowed';
  }

  canEarnActivityXp(guildId, userId) {
    const status = this.activityRoleStatus(guildId, userId);
    const key = `${guildId}:${userId}`;
    if (status === 'unknown' && !this.missingActivityRoles.has(key)) {
      this.missingActivityRoles.add(key);
      console.warn(
        'XP activity reward skipped; Discord member roles are unavailable.',
      );
    }
    return status === 'allowed';
  }

  assertActivityReward(guildId, userId) {
    const status = this.activityRoleStatus(guildId, userId);
    if (status !== 'allowed')
      throw new XpError(
        status === 'excluded'
          ? 'REWARD_ROLE_EXCLUDED'
          : 'MEMBER_ROLES_UNAVAILABLE',
      );
  }

  observeMemberRoles(
    guildId,
    userId,
    roleIds,
    timestamp,
    expectedRevision = null,
  ) {
    if (
      !Array.isArray(roleIds) ||
      roleIds.some((id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id)) ||
      !Number.isSafeInteger(timestamp)
    )
      throw new XpError('MEMBER_ROLES_UNAVAILABLE');
    const key = `${guildId}:${userId}`;
    const previous = this.activityMembers.get(key);
    if (
      previous &&
      (timestamp < previous.observedAt ||
        (expectedRevision !== null &&
          expectedRevision !== previous.revision &&
          timestamp === previous.observedAt))
    )
      return;
    const before = this.activityRoleStatus(guildId, userId);
    const excluded = this.settings(guildId, 'activity').value.excludedRoleIds;
    const after = excluded.some((id) => roleIds.includes(id))
      ? 'excluded'
      : 'allowed';
    const session = before !== after ? this.session(guildId, userId) : null;
    if (session && before !== after)
      this.transaction(() => {
        const settled = this.settle(session, timestamp);
        this.saveSession({ ...settled, elapsedMs: 0, weightedMs: 0 });
      });
    this.activityMembers.set(key, {
      guildId,
      userId,
      roleIds: [...roleIds],
      observedAt: timestamp,
      eligibleSince: !previous
        ? excluded.length
          ? timestamp
          : (this.activityPolicyChangedAt.get(guildId) ?? -Infinity)
        : before !== after
          ? Math.max(timestamp, session?.updatedAt ?? timestamp)
          : previous.eligibleSince,
      revision: ++this.activityRoleRevision,
    });
    this.missingActivityRoles.delete(key);
    if (previous && this.onMemberRolesChanged) {
      const addedRoleIds = roleIds.filter(
        (roleId) => !previous.roleIds.includes(roleId),
      );
      const removedRoleIds = previous.roleIds.filter(
        (roleId) => !roleIds.includes(roleId),
      );
      if (addedRoleIds.length || removedRoleIds.length)
        this.onMemberRolesChanged({
          guildId,
          userId,
          addedRoleIds,
          removedRoleIds,
        });
    }
  }

  forgetMemberRoles(guildId, userId) {
    if (userId) {
      const key = `${guildId}:${userId}`;
      this.activityMembers.delete(key);
      this.missingActivityRoles.delete(key);
      return;
    }
    for (const [key, member] of this.activityMembers)
      if (member.guildId === guildId && (!userId || member.userId === userId)) {
        this.activityMembers.delete(key);
        this.missingActivityRoles.delete(key);
      }
  }

  removeActivityRole(guildId, roleId, timestamp) {
    for (const entry of this.activityMembers.values())
      if (entry.guildId === guildId && entry.roleIds.includes(roleId))
        this.observeMemberRoles(
          guildId,
          entry.userId,
          entry.roleIds.filter((id) => id !== roleId),
          timestamp,
        );
  }

  member(guildId, userId) {
    return this.database
      .prepare('SELECT * FROM xp_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId);
  }

  botStatus(guildId) {
    const { version, value } = this.settings(guildId, 'bot');
    return { version, ...value };
  }

  canUseXp(guildId, userId) {
    return userId === XP_OWNER_ID || !this.botStatus(guildId).paused;
  }

  assertXpActive(guildId, userId) {
    if (!this.canUseXp(guildId, this.xpActor ?? userId))
      throw new XpError('BOT_PAUSED');
  }

  ensureMember(guildId, userId) {
    const inserted = this.database
      .prepare(
        'INSERT OR IGNORE INTO xp_members (guild_id, user_id) VALUES (?, ?)',
      )
      .run(guildId, userId);
    if (inserted.changes) this.attendanceCache = null;
    return this.member(guildId, userId);
  }

  activate(guildId, userId, timestamp = Date.now(), joinedAt = null) {
    return this.transaction(() => {
      if (
        !Number.isSafeInteger(timestamp) ||
        (joinedAt !== null && (!Number.isSafeInteger(joinedAt) || joinedAt < 0))
      )
        throw new XpError('INVALID_MEMBER');
      let member = this.member(guildId, userId);
      if (
        member &&
        !member.active &&
        joinedAt !== null &&
        member.joined_at !== null &&
        joinedAt <= member.joined_at
      ) {
        throw new XpError('STALE_MEMBER');
      }
      if (
        member?.active &&
        member.joined_at !== null &&
        joinedAt !== null &&
        joinedAt > member.joined_at
      ) {
        this.leave(guildId, userId, timestamp);
        member = this.member(guildId, userId);
      }
      if (
        member &&
        !member.active &&
        this.canUseXp(guildId, userId) &&
        this.settings(guildId, 'lifecycle').value.resetOnLeave
      ) {
        this.resetBalance(guildId, userId, timestamp, 'join');
      }
      this.database
        .prepare(
          `
        INSERT INTO xp_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)
        ON CONFLICT (guild_id, user_id) DO UPDATE SET active = 1,
          joined_at = CASE WHEN joined_at IS NULL THEN excluded.joined_at
            WHEN excluded.joined_at IS NULL THEN joined_at
            ELSE MAX(joined_at, excluded.joined_at) END
      `,
        )
        .run(guildId, userId, joinedAt);
      if (!member || !member.active)
        this.enqueueNickname(guildId, userId, timestamp);
      if (!member || !member.active) this.attendanceCache = null;
      return this.member(guildId, userId);
    });
  }

  applyXp(
    guildId,
    userId,
    deltaMilli,
    {
      key,
      kind,
      timestamp,
      expectedResetVersion = null,
      expectedGeneration = null,
      gameLease = null,
    },
  ) {
    if (!this.transactionDepth)
      throw new Error('XP changes require a transaction.');
    this.assertXpActive(guildId, userId);
    if (['message', 'voice', 'attendance'].includes(kind))
      this.assertActivityReward(guildId, userId);
    if (
      !Number.isSafeInteger(deltaMilli) ||
      !Number.isSafeInteger(timestamp) ||
      typeof key !== 'string' ||
      !key ||
      key.length > 200 ||
      ![
        'message',
        'voice',
        'attendance',
        'reset',
        'refund',
        'adjust',
        'gift_send',
        'gift_receive',
        'purchase',
        'game_bet',
        'game_payout',
        'casino_release',
        'personal_role_promotion',
        'raffle_reserve',
        'raffle',
        'forum_reward',
        'forum_revoke',
        'quiz_reward',
        'santa_reward',
      ].includes(kind) ||
      ([
        'reset',
        'gift_send',
        'purchase',
        'game_bet',
        'casino_release',
        'personal_role_promotion',
        'raffle_reserve',
        'forum_revoke',
      ].includes(kind)
        ? deltaMilli > 0
        : kind !== 'adjust' && deltaMilli < 0) ||
      (expectedResetVersion !== null &&
        (!Number.isSafeInteger(expectedResetVersion) ||
          expectedResetVersion < 0)) ||
      (kind === 'refund' &&
        (deltaMilli <= 0 ||
          !Number.isSafeInteger(expectedResetVersion) ||
          expectedResetVersion < 0)) ||
      (expectedGeneration !== null &&
        (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1))
    )
      throw new XpError('INVALID_TRANSACTION');
    const request = JSON.stringify({
      deltaMilli,
      kind,
      expectedResetVersion,
      expectedGeneration,
    });
    const previous = this.database
      .prepare(
        `
      SELECT id, delta_milli, balance_after, kind, request_json FROM xp_ledger
      WHERE guild_id = ? AND user_id = ? AND operation_key = ?
    `,
      )
      .get(guildId, userId, key);
    if (previous) {
      const { request_json: fingerprint, ...result } = previous;
      if (fingerprint !== request) throw new XpError('TRANSACTION_CONFLICT');
      return { ...result, duplicate: true };
    }
    const member = this.member(guildId, userId);
    if (!member) throw new XpError('INVALID_MEMBER');
    const forfeited =
      kind === 'refund' && expectedResetVersion !== member.reset_version;
    if (
      kind !== 'refund' &&
      kind !== 'reset' &&
      (!member.active ||
        (expectedResetVersion !== null &&
          expectedResetVersion !== member.reset_version) ||
        (expectedGeneration !== null &&
          expectedGeneration !== member.generation))
    )
      throw new XpError('STALE_MEMBER');
    if (member.xp_milli % 1000 !== 0) throw new XpError('INVALID_BALANCE');
    const delta = forfeited ? 0 : roundXpMilli(deltaMilli);
    const balance = member.xp_milli + delta;
    const reserved = this.reservedPvpMilli(
      guildId,
      userId,
      member.reset_version,
    );
    if (
      !Number.isSafeInteger(balance) ||
      balance < 0 ||
      !Number.isSafeInteger(balance + reserved)
    )
      throw new XpError('INVALID_BALANCE');
    const game = this.gameReservation(guildId, userId, member);
    if (game && game.lease !== gameLease && kind !== 'reset') {
      if (balance < game.stakeMilli) throw new XpError('GAME_FUNDS_RESERVED');
      if (!Number.isSafeInteger(balance + reserved + game.gainMilli))
        throw new XpError('INVALID_BALANCE');
    }
    this.database
      .prepare(
        'UPDATE xp_members SET xp_milli = ? WHERE guild_id = ? AND user_id = ?',
      )
      .run(balance, guildId, userId);
    const result = this.database
      .prepare(
        `
      INSERT INTO xp_ledger (guild_id, user_id, operation_key, kind, delta_milli,
        balance_after, reset_version, request_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        guildId,
        userId,
        key,
        forfeited ? 'refund_forfeited' : kind,
        delta,
        balance,
        member.reset_version,
        request,
        timestamp,
      );
    if (
      this.progress(guildId, member.xp_milli).level !==
      this.progress(guildId, balance).level
    ) {
      this.enqueueNickname(guildId, userId, timestamp, this.levelJobDelayMs);
    }
    return {
      id: Number(result.lastInsertRowid),
      delta_milli: delta,
      balance_after: balance,
      kind: forfeited ? 'refund_forfeited' : kind,
      duplicate: false,
    };
  }

  refundXp(guildId, userId, amountMilli, key, expectedResetVersion, timestamp) {
    return this.transaction(() =>
      this.applyXp(guildId, userId, amountMilli, {
        key,
        kind: 'refund',
        timestamp,
        expectedResetVersion,
      }),
    );
  }

  reservedPvpMilli(guildId, userId, resetVersion) {
    return this.database
      .prepare(
        `
      SELECT COALESCE(SUM(amount),0) AS amount FROM (
        SELECT amount_xp * 1000 AS amount
        FROM xp_pvp_matches WHERE guild_id = ? AND state IN ('selection', 'waiting', 'draw')
          AND ((creator_id = ? AND creator_reset_version = ?)
            OR (opponent_id = ? AND opponent_reset_version = ?))
        UNION ALL
        SELECT reserve_milli AS amount FROM xp_rps_rounds
          WHERE guild_id=? AND user_id=? AND reset_version=?
            AND state IN ('choosing','revealing','draw')
      )
    `,
      )
      .get(
        guildId,
        userId,
        resetVersion,
        userId,
        resetVersion,
        guildId,
        userId,
        resetVersion,
      ).amount;
  }

  gameReservation(guildId, userId, member = this.member(guildId, userId)) {
    const reservation = this.gameReservations.get(`${guildId}:${userId}`);
    return reservation &&
      !reservation.signal.aborted &&
      member?.active &&
      member.generation === reservation.generation &&
      member.reset_version === reservation.resetVersion
      ? reservation
      : null;
  }

  reserveGameXp(guildId, userId, member, stakeMilli, payoutMilli, lease) {
    const reserved = this.reservedPvpMilli(
      guildId,
      userId,
      member.reset_version,
    );
    const gainMilli = Math.max(0, payoutMilli - stakeMilli);
    if (
      member.xp_milli < stakeMilli ||
      !Number.isSafeInteger(member.xp_milli + reserved + gainMilli)
    )
      throw new XpError('INVALID_BALANCE');
    if (this.gameReservation(guildId, userId, member))
      throw new XpError('GAME_IN_PROGRESS');
    this.gameReservations.set(`${guildId}:${userId}`, {
      lease,
      signal: lease.controller.signal,
      generation: member.generation,
      resetVersion: member.reset_version,
      stakeMilli,
      gainMilli,
    });
  }

  releaseGameXp(guildId, userId, lease) {
    const key = `${guildId}:${userId}`;
    if (this.gameReservations.get(key)?.lease === lease)
      this.gameReservations.delete(key);
  }

  resetBalance(guildId, userId, timestamp, reason) {
    const levelRoleIds = pendingLevelRoleIds(this, guildId, userId);
    cancelMemberPvp(this, guildId, userId, timestamp, reason);
    cancelMemberRps(this, guildId, userId, timestamp, reason);
    const member = this.member(guildId, userId);
    this.applyXp(guildId, userId, -member.xp_milli, {
      key: `reset:${reason}:${member.generation}:${member.reset_version}`,
      kind: 'reset',
      timestamp,
    });
    this.database
      .prepare(
        `
      UPDATE xp_members SET reset_version = reset_version + 1
      WHERE guild_id = ? AND user_id = ?
    `,
      )
      .run(guildId, userId);
    this.database
      .prepare(
        `
      UPDATE xp_jobs SET state = 'cancelled', claim_token = NULL, claimed_until = NULL
      WHERE guild_id = ? AND user_id = ? AND state IN ('pending', 'processing', 'review')
    `,
      )
      .run(guildId, userId);
    enqueueLevelRoles(this, guildId, userId, timestamp, levelRoleIds);
  }

  enqueueNickname(guildId, userId, timestamp, delayMs = 0) {
    enqueueLevelRoles(this, guildId, userId, timestamp, [], delayMs);
    if (userId === XP_OWNER_ID) {
      this.cancelOwnerNicknameJobs(guildId);
      return;
    }
    const member = this.member(guildId, userId);
    const pending = this.database
      .prepare(
        `
      SELECT id FROM xp_jobs WHERE guild_id = ? AND user_id = ? AND kind = 'nickname'
        AND state = 'pending' AND generation = ? AND reset_version = ? LIMIT 1
    `,
      )
      .get(guildId, userId, member.generation, member.reset_version);
    if (pending) {
      if (delayMs > 0)
        this.database
          .prepare('UPDATE xp_jobs SET available_at = ? WHERE id = ?')
          .run(timestamp + delayMs, pending.id);
      return;
    }
    this.database
      .prepare(
        `
      INSERT INTO xp_jobs (guild_id, user_id, kind, generation, reset_version, state,
        available_at, created_at) VALUES (?, ?, 'nickname', ?, ?, 'pending', ?, ?)
    `,
      )
      .run(
        guildId,
        userId,
        member.generation,
        member.reset_version,
        timestamp + delayMs,
        timestamp,
      );
  }

  cancelOwnerNicknameJobs(guildId) {
    this.database
      .prepare(
        `UPDATE xp_jobs SET state = 'cancelled', error_code = NULL,
          claim_token = NULL, claimed_until = NULL
        WHERE guild_id = ? AND user_id = ? AND kind = 'nickname'
          AND state IN ('pending', 'processing', 'review')`,
      )
      .run(guildId, XP_OWNER_ID);
  }

  claimJob(
    guildId,
    timestamp,
    leaseMs = 30000,
    excludedUserIds = [],
    kind = 'nickname',
  ) {
    if (
      !Number.isSafeInteger(timestamp) ||
      !Number.isSafeInteger(leaseMs) ||
      !Number.isSafeInteger(timestamp + leaseMs) ||
      leaseMs < 1 ||
      leaseMs > 300000 ||
      !Array.isArray(excludedUserIds) ||
      excludedUserIds.some((id) => typeof id !== 'string')
    )
      throw new XpError('INVALID_JOB');
    if (!['nickname', 'levelrole'].includes(kind))
      throw new XpError('INVALID_JOB');
    return this.transaction(() => {
      if (kind === 'nickname') this.cancelOwnerNicknameJobs(guildId);
      this.database
        .prepare(
          `
        UPDATE xp_jobs SET state = 'review', claim_token = NULL, claimed_until = NULL
        WHERE guild_id = ? AND kind = ? AND state = 'processing' AND claimed_until <= ? AND attempts >= 3
      `,
        )
        .run(guildId, kind, timestamp);
      const job = this.database
        .prepare(
          `
        SELECT j.* FROM xp_jobs j JOIN xp_members m
          ON m.guild_id = j.guild_id AND m.user_id = j.user_id
        WHERE j.guild_id = ? AND j.kind = ? AND m.active = 1 AND m.generation = j.generation AND m.reset_version = j.reset_version
          AND ((j.state = 'pending' AND j.available_at <= ?)
            OR (j.state = 'processing' AND j.claimed_until <= ?))
          ${excludedUserIds.length ? `AND j.user_id NOT IN (${excludedUserIds.map(() => '?').join(',')})` : ''}
          AND j.attempts < 3 ORDER BY j.id LIMIT 1
      `,
        )
        .get(guildId, kind, timestamp, timestamp, ...excludedUserIds);
      if (!job) return null;
      const token = randomUUID();
      return this.database
        .prepare(
          `
        UPDATE xp_jobs SET state = 'processing', attempts = attempts + 1,
          claimed_until = ?, claim_token = ? WHERE id = ? RETURNING *
      `,
        )
        .get(timestamp + leaseMs, token, job.id);
    });
  }

  finishJob(id, token, timestamp, errorCode = null, retryAfterMs = 0) {
    return this.transaction(() => {
      if (
        !Number.isSafeInteger(id) ||
        typeof token !== 'string' ||
        !Number.isSafeInteger(timestamp) ||
        !Number.isSafeInteger(retryAfterMs) ||
        retryAfterMs < 0 ||
        retryAfterMs > 86400000 ||
        (errorCode !== null &&
          (typeof errorCode !== 'string' || !/^[A-Z_]{1,60}$/.test(errorCode)))
      ) {
        throw new XpError('INVALID_JOB');
      }
      const job = this.database
        .prepare(
          `
        SELECT * FROM xp_jobs WHERE id = ? AND state = 'processing' AND claim_token = ?
          AND claimed_until > ?
      `,
        )
        .get(id, token, timestamp);
      if (!job) throw new XpError('JOB_CONFLICT');
      const state = errorCode
        ? job.attempts >= 3
          ? 'review'
          : 'pending'
        : 'completed';
      const availableAt =
        state === 'pending'
          ? timestamp + Math.max(1000 * 2 ** job.attempts, retryAfterMs)
          : timestamp;
      if (!Number.isSafeInteger(availableAt)) throw new XpError('INVALID_JOB');
      this.database
        .prepare(
          `
        UPDATE xp_jobs SET state = ?, available_at = ?, error_code = ?,
          claim_token = NULL, claimed_until = NULL WHERE id = ?
      `,
        )
        .run(state, availableAt, errorCode, id);
      return state;
    });
  }

  daily(guildId, userId, day, xpMilli = 0, messages = 0, voiceMs = 0) {
    this.database
      .prepare(
        `
      INSERT INTO xp_daily (guild_id, user_id, day, xp_milli, messages, voice_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (guild_id, user_id, day) DO UPDATE SET
        xp_milli = xp_milli + excluded.xp_milli,
        messages = messages + excluded.messages,
        voice_ms = voice_ms + excluded.voice_ms
    `,
      )
      .run(guildId, userId, day, xpMilli, messages, voiceMs);
  }

  message(guildId, userId, messageId, timestamp) {
    return this.transaction(() => {
      const receipt = this.database
        .prepare(
          'INSERT OR IGNORE INTO xp_message_receipts (message_id, guild_id, user_id) VALUES (?, ?, ?)',
        )
        .run(messageId, guildId, userId);
      if (!receipt.changes) return 0;
      const bot = this.botStatus(guildId);
      if (
        userId !== XP_OWNER_ID &&
        (bot.paused || (bot.version > 0 && timestamp <= bot.changedAt))
      )
        return 0;
      const inserted = this.database
        .prepare(
          'INSERT OR IGNORE INTO xp_messages (message_id, timestamp) VALUES (?, ?)',
        )
        .run(messageId, timestamp);
      if (!inserted.changes) return 0;
      const member = this.ensureMember(guildId, userId);
      if (!member.active) return 0;
      const settings = this.settings(guildId, 'activity').value;
      const eligible =
        this.canEarnActivityXp(guildId, userId) &&
        timestamp >=
          (this.activityMembers.get(`${guildId}:${userId}`)?.eligibleSince ??
            this.activityPolicyChangedAt.get(guildId) ??
            -Infinity) &&
        (member.last_message_at === null ||
          timestamp - member.last_message_at >= settings.messageCooldownMs);
      const xpMilli = eligible ? settings.messageXp * 1000 : 0;
      this.database
        .prepare(
          `
        UPDATE xp_members SET messages = messages + 1,
          last_message_at = CASE WHEN ? THEN ? ELSE last_message_at END
        WHERE guild_id = ? AND user_id = ?
      `,
        )
        .run(Number(eligible), timestamp, guildId, userId);
      if (xpMilli) {
        this.applyXp(guildId, userId, xpMilli, {
          key: `message:${messageId}`,
          kind: 'message',
          timestamp,
        });
      }
      this.daily(guildId, userId, dayKey(timestamp), xpMilli, 1);
      return xpMilli;
    });
  }

  attendance(guildId, userId, timestamp) {
    return this.transaction(
      () => this.awardAttendance(guildId, userId, timestamp).awarded,
    );
  }

  checkIn(guildId, userId, timestamp) {
    return this.transaction(() => ({
      ...this.awardAttendance(guildId, userId, timestamp),
      ...this.attendanceProfile(guildId, userId, timestamp),
    }));
  }

  awardAttendance(guildId, userId, timestamp) {
    this.assertXpActive(guildId, userId);
    this.assertActivityReward(guildId, userId);
    const day = dayKey(timestamp);
    const archived = this.database
      .prepare(
        'SELECT last_day FROM xp_attendance_archive WHERE guild_id=? AND user_id=?',
      )
      .get(guildId, userId);
    if (archived && day <= archived.last_day)
      throw new XpError('STALE_REQUEST');
    const inserted = this.database
      .prepare(
        `
        INSERT OR IGNORE INTO xp_attendance (guild_id, user_id, day) VALUES (?, ?, ?)
      `,
      )
      .run(guildId, userId, day);
    if (!inserted.changes) return { awarded: false, rewardXp: 0 };
    this.attendanceCache = null;
    const member = this.ensureMember(guildId, userId);
    if (!member.active) throw new XpError('STALE_MEMBER');
    const rewardXp = this.settings(guildId, 'attendance').value.rewardXp;
    const xpMilli = rewardXp * 1000;
    this.applyXp(guildId, userId, xpMilli, {
      key: `attendance:${day}`,
      kind: 'attendance',
      timestamp,
    });
    this.daily(guildId, userId, day, xpMilli);
    return { awarded: true, rewardXp };
  }

  attendanceProfile(guildId, userId, timestamp) {
    const today = dayKey(timestamp);
    const snapshot = this.#attendanceSnapshot(guildId, timestamp);
    if (snapshot)
      return {
        ...(snapshot.members.get(userId) ?? {
          userId,
          total: 0,
          streak: 0,
          totalRank: null,
          streakRank: null,
          lastDay: null,
        }),
      };
    return (
      this.database
        .prepare(
          `${this.#attendanceRankingSql(guildId, today)}
      SELECT * FROM ranked WHERE userId = ?
    `,
        )
        .get(guildId, today, today, dayKey(timestamp - 86400000), userId) ?? {
        userId,
        total: 0,
        streak: 0,
        totalRank: null,
        streakRank: null,
        lastDay: null,
      }
    );
  }

  attendanceCalendar(guildId, userId, timestamp) {
    const today = dayKey(timestamp);
    const days = this.database
      .prepare(
        'SELECT day FROM xp_attendance WHERE guild_id = ? AND user_id = ? AND day <= ? ORDER BY day',
      )
      .all(guildId, userId, today)
      .map((row) => row.day);
    const archived = this.database
      .prepare(
        'SELECT * FROM xp_attendance_archive WHERE guild_id=? AND user_id=? AND last_day<=?',
      )
      .get(guildId, userId, today);
    let best = archived?.best_streak ?? 0;
    let streak = archived?.last_streak ?? 0;
    let previous = archived
      ? Date.parse(`${archived.last_day}T00:00:00Z`)
      : null;
    for (const day of days) {
      const current = Date.parse(`${day}T00:00:00Z`);
      streak =
        previous !== null && current - previous === 86400000 ? streak + 1 : 1;
      best = Math.max(best, streak);
      previous = current;
    }
    return {
      today,
      days: days.filter((day) => day.startsWith(today.slice(0, 7))),
      best,
    };
  }

  attendanceLeaderboard(guildId, kind, timestamp) {
    if (!['total', 'streak'].includes(kind))
      throw new XpError('INVALID_RANKING');
    const today = dayKey(timestamp);
    const snapshot = this.#attendanceSnapshot(guildId, timestamp);
    if (snapshot) return snapshot[kind].map((row) => ({ ...row }));
    return this.database
      .prepare(
        `${this.#attendanceRankingSql(guildId, today)}
      SELECT * FROM ranked WHERE ${kind} > 0 ORDER BY ${kind} DESC, userId LIMIT 10
    `,
      )
      .all(guildId, today, today, dayKey(timestamp - 86400000));
  }

  #attendanceRankingSql(guildId, today) {
    const historical = this.database
      .prepare(
        'SELECT 1 FROM xp_attendance_summary WHERE guild_id = ? AND last_day > ? LIMIT 1',
      )
      .get(guildId, today);
    return historical ? ATTENDANCE_RANKING_SQL : CURRENT_ATTENDANCE_RANKING_SQL;
  }

  #attendanceSnapshot(guildId, timestamp) {
    const today = dayKey(timestamp);
    const dataVersion = this.database
      .prepare('PRAGMA data_version')
      .get().data_version;
    if (
      this.attendanceCache?.guildId === guildId &&
      this.attendanceCache.day === today &&
      this.attendanceCache.dataVersion === dataVersion
    )
      return this.attendanceCache;
    const rows = this.database
      .prepare(
        `${this.#attendanceRankingSql(guildId, today)}
      SELECT * FROM ranked LIMIT 50001`,
      )
      .all(guildId, today, today, dayKey(timestamp - 86400000));
    if (rows.length > 50000) {
      this.attendanceCache = null;
      return null;
    }
    const sorted = (kind) =>
      rows
        .filter((row) => row[kind] > 0)
        .sort(
          (a, b) =>
            b[kind] - a[kind] ||
            (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
        )
        .slice(0, 10);
    this.attendanceCache = {
      guildId,
      day: today,
      dataVersion,
      members: new Map(rows.map((row) => [row.userId, row])),
      total: sorted('total'),
      streak: sorted('streak'),
    };
    return this.attendanceCache;
  }

  session(guildId, userId) {
    return this.database
      .prepare(
        `
      SELECT guild_id AS guildId, user_id AS userId, channel_id AS channelId,
        updated_at AS updatedAt, elapsed_ms AS elapsedMs,
        weighted_ms AS weightedMs, multiplier
      FROM xp_voice WHERE guild_id = ? AND user_id = ?
    `,
      )
      .get(guildId, userId);
  }

  settle(session, timestamp) {
    if (!this.canUseXp(session.guildId, session.userId))
      return { ...session, updatedAt: timestamp, elapsedMs: 0, weightedMs: 0 };
    const canEarn = this.canEarnActivityXp(session.guildId, session.userId);
    const activity = this.settings(session.guildId, 'activity').value;
    if (
      !Number.isSafeInteger(activity.voiceMuteReductionPercent) ||
      activity.voiceMuteReductionPercent < 0 ||
      activity.voiceMuteReductionPercent > 100
    )
      throw new XpError('INVALID_SETTINGS');
    // Keep baseline state weights so a 0% or 100% reduction cannot erase mute state.
    const multiplier =
      session.multiplier === XP_SETTINGS.mutedMultiplier
        ? (100 - activity.voiceMuteReductionPercent) / 100
        : session.multiplier;
    const result = advanceVoice(
      { ...session, multiplier },
      timestamp,
      canEarn ? activity.voiceXp : 0,
    );
    result.session.multiplier = session.multiplier;
    if (!canEarn) {
      result.session.elapsedMs = 0;
      result.session.weightedMs = 0;
    }
    this.database
      .prepare(
        `
      UPDATE xp_members SET voice_ms = voice_ms + ?
      WHERE guild_id = ? AND user_id = ?
    `,
      )
      .run(result.durationMs, session.guildId, session.userId);
    if (result.xpMilli) {
      const member = this.member(session.guildId, session.userId);
      this.applyXp(session.guildId, session.userId, result.xpMilli, {
        key: `voice:${member.generation}:${session.updatedAt}:${timestamp}`,
        kind: 'voice',
        timestamp,
      });
      this.daily(
        session.guildId,
        session.userId,
        dayKey(timestamp),
        result.xpMilli,
      );
    }
    for (const segment of splitVoiceDays(session.updatedAt, timestamp)) {
      this.daily(
        session.guildId,
        session.userId,
        segment.day,
        0,
        0,
        segment.durationMs,
      );
    }
    return result.session;
  }

  saveSession(session) {
    this.database
      .prepare(
        `
      INSERT INTO xp_voice (guild_id, user_id, channel_id, updated_at, elapsed_ms, weighted_ms, multiplier)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (guild_id, user_id) DO UPDATE SET
        channel_id = excluded.channel_id, updated_at = excluded.updated_at,
        elapsed_ms = excluded.elapsed_ms, weighted_ms = excluded.weighted_ms,
        multiplier = excluded.multiplier
    `,
      )
      .run(
        session.guildId,
        session.userId,
        session.channelId,
        session.updatedAt,
        session.elapsedMs,
        session.weightedMs,
        session.multiplier,
      );
  }

  voice(guildId, userId, channelId, multiplier, timestamp) {
    return this.transaction(() => {
      const previous = this.session(guildId, userId);
      const settled = previous ? this.settle(previous, timestamp) : null;
      if (!channelId) {
        this.database
          .prepare('DELETE FROM xp_voice WHERE guild_id = ? AND user_id = ?')
          .run(guildId, userId);
        return;
      }
      const member = this.ensureMember(guildId, userId);
      if (!member.active) return;
      this.saveSession({
        guildId,
        userId,
        updatedAt: timestamp,
        elapsedMs: 0,
        weightedMs: 0,
        ...settled,
        channelId,
        multiplier,
      });
    });
  }

  checkpoint(timestamp) {
    this.transaction(() => {
      const sessions = this.database
        .prepare('SELECT guild_id, user_id FROM xp_voice')
        .all();
      for (const session of sessions) {
        this.saveSession(
          this.settle(
            this.session(session.guild_id, session.user_id),
            timestamp,
          ),
        );
      }
    });
  }

  // Idempotency keys are Discord snowflakes or expiring shop buttons, so old ones are never replayed.
  pruneHistory(timestamp) {
    if (timestamp - this.lastHistoryPrune < HISTORY_BATCH_INTERVAL_MS) return;
    const result = this.transaction(() =>
      archiveXpHistory(this.database, timestamp),
    );
    if (result.attendance) this.attendanceCache = null;
    this.lastHistoryPrune = timestamp;
  }

  resetVoice() {
    this.database.prepare('DELETE FROM xp_voice').run();
  }

  activeUserIds(guildId) {
    return this.database
      .prepare(
        'SELECT user_id AS userId FROM xp_members WHERE guild_id = ? AND active = 1',
      )
      .all(guildId)
      .map((member) => member.userId);
  }

  leave(guildId, userId, timestamp) {
    this.transaction(() => {
      const member = this.member(guildId, userId);
      if (!member?.active) return;
      this.attendanceCache = null;
      const session = this.session(guildId, userId);
      if (session) this.settle(session, timestamp);
      if (
        this.canUseXp(guildId, userId) &&
        this.settings(guildId, 'lifecycle').value.resetOnLeave
      ) {
        this.resetBalance(guildId, userId, timestamp, 'leave');
      } else {
        cancelMemberPvp(this, guildId, userId, timestamp, 'leave');
        cancelMemberRps(this, guildId, userId, timestamp, 'leave');
      }
      this.database
        .prepare('DELETE FROM xp_voice WHERE guild_id = ? AND user_id = ?')
        .run(guildId, userId);
      this.database
        .prepare(
          `
        UPDATE xp_members SET active = 0, generation = generation + 1, last_message_at = NULL
        WHERE guild_id = ? AND user_id = ?
      `,
        )
        .run(guildId, userId);
      this.database
        .prepare(
          `
        UPDATE xp_jobs SET state = 'cancelled', claim_token = NULL, claimed_until = NULL
        WHERE guild_id = ? AND user_id = ? AND state IN ('pending', 'processing', 'review')
      `,
        )
        .run(guildId, userId);
    });
  }

  progress(guildId, xpMilli) {
    return levelProgress(
      xpMilli,
      this.settings(guildId, 'activity').value.levelFormula,
    );
  }

  levelTarget(guildId, userId, targetLevel = null) {
    const xpMilli = this.member(guildId, userId)?.xp_milli ?? 0;
    const formula = this.settings(guildId, 'activity').value.levelFormula;
    const current = levelProgress(xpMilli, formula);
    const goal = targetLevel ?? current.level + 1;
    if (!Number.isSafeInteger(goal) || goal < 0)
      throw new XpError('INVALID_LEVEL_TARGET');
    let targetXp;
    try {
      targetXp = xpForLevel(goal, formula);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new XpError('INVALID_LEVEL_TARGET', { cause: error });
    }
    const targetMilli = targetXp * 1000;
    if (!Number.isSafeInteger(targetMilli))
      throw new XpError('INVALID_LEVEL_TARGET');
    const startMilli = xpForLevel(current.level, formula) * 1000;
    const completed = current.level >= goal;
    return {
      currentLevel: current.level,
      currentXp: xpMilli / 1000,
      targetLevel: goal,
      targetXp,
      remainingXp: Math.max(0, targetMilli - xpMilli) / 1000,
      progress: completed
        ? 1
        : (xpMilli - startMilli) / (targetMilli - startMilli),
      completed,
    };
  }

  levelTips(guildId, userId, timestamp) {
    const activity = this.settings(guildId, 'activity').value;
    const settings = activity.levelTips;
    const { start, end } = statsPeriod(1, timestamp);
    const { roundCount } = this.database
      .prepare(
        `
      SELECT COUNT(*) AS roundCount FROM (
        SELECT 1 FROM xp_game_rounds
        WHERE guild_id = ? AND user_id = ?
          AND game IN (${XP_GAMES.map(() => '?').join(',')})
          AND created_at >= ? AND created_at < ? LIMIT ?
      )
    `,
      )
      .get(guildId, userId, ...XP_GAMES, start, end, settings.casinoMinPlays);
    const { messages, voiceMs } = this.stats(guildId, userId, 1, timestamp);
    const kinds = [];
    if (roundCount === settings.casinoMinPlays) kinds.push('casino');
    if (voiceMs <= settings.voiceMaxMinutes * 60000) kinds.push('voice');
    if (messages <= settings.chatMaxMessages) kinds.push('chat');
    if (!kinds.length) kinds.push('steady');
    return {
      kinds,
      voiceMuteReductionPercent: activity.voiceMuteReductionPercent,
      settings,
    };
  }

  giftRecords(guildId, userId, page = 1) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 999999999)
      throw new XpError('INVALID_PROFILE_COMPONENT');
    const { totalXp, count } = this.database
      .prepare(
        `SELECT COALESCE(SUM(amount_xp),0) AS totalXp, COUNT(*) AS count
         FROM xp_gift_totals WHERE guild_id=? AND sender_id=?`,
      )
      .get(guildId, userId);
    const pages = Math.max(1, Math.ceil(count / 10));
    page = Math.min(page, pages);
    const recipients = this.database
      .prepare(
        `SELECT recipient_id AS userId, amount_xp AS amountXp
         FROM xp_gift_totals WHERE guild_id=? AND sender_id=?
         ORDER BY amount_xp DESC, recipient_id LIMIT 10 OFFSET ?`,
      )
      .all(guildId, userId, (page - 1) * 10)
      .map((recipient) => ({ ...recipient }));
    return { totalXp, page, pages, recipients };
  }

  profile(guildId, userId) {
    const member = this.database
      .prepare('SELECT * FROM xp_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId);
    const xpMilli = member?.xp_milli ?? 0;
    const rank = member?.active
      ? this.database
          .prepare(
            `
      SELECT COUNT(*) + 1 AS rank FROM xp_members
      WHERE guild_id = ? AND active = 1 AND xp_milli > ?
    `,
          )
          .get(guildId, xpMilli).rank
      : null;
    return {
      ...this.progress(guildId, xpMilli),
      rank,
      messages: member?.messages ?? 0,
      voiceMs: member?.voice_ms ?? 0,
    };
  }

  leaderboard(guildId) {
    return this.database
      .prepare(
        `
      SELECT user_id AS userId, xp_milli FROM xp_members
      WHERE guild_id = ? AND active = 1 ORDER BY xp_milli DESC, user_id LIMIT 10
    `,
      )
      .all(guildId)
      .map((member) => ({
        userId: member.userId,
        ...this.profile(guildId, member.userId),
      }));
  }

  activityRanks(guildId, userId, days, timestamp) {
    const { firstDay, lastDay } = statsPeriod(days, timestamp);
    return (
      this.database
        .prepare(
          `
        WITH activity AS (
          SELECT user_id, SUM(messages) AS messages, SUM(voice_ms) AS voiceMs
          FROM xp_daily WHERE guild_id = ? AND day BETWEEN ? AND ?
          GROUP BY user_id
        ), members AS (
          SELECT m.user_id, COALESCE(a.messages, 0) AS messages,
            COALESCE(a.voiceMs, 0) AS voiceMs
          FROM xp_members m LEFT JOIN activity a ON a.user_id = m.user_id
          WHERE m.guild_id = ? AND m.active = 1
        )
        SELECT messages, voiceMs,
          (SELECT COUNT(*) + 1 FROM members WHERE messages > own.messages) AS messageRank,
          (SELECT COUNT(*) + 1 FROM members WHERE voiceMs > own.voiceMs) AS voiceRank
        FROM members own WHERE user_id = ?
      `,
        )
        .get(guildId, firstDay, lastDay, guildId, userId) ?? {
        messages: 0,
        voiceMs: 0,
        messageRank: null,
        voiceRank: null,
      }
    );
  }

  stats(guildId, userId, days, timestamp) {
    if (days === null) {
      const condition = `guild_id=?${userId ? ' AND user_id=?' : ''}`;
      const values = [guildId, ...(userId ? [userId] : [])];
      return this.database
        .prepare(
          `
          SELECT COALESCE(SUM(messages),0) AS messages,
            COALESCE(SUM(voice_ms),0) AS voiceMs,
            ROUND(COALESCE(SUM(xp_milli),0)/1000.0) AS earnedXp,
            COUNT(DISTINCT user_id) AS participants FROM (
              SELECT user_id,xp_milli,messages,voice_ms FROM xp_daily WHERE ${condition}
              UNION ALL
              SELECT user_id,xp_milli,messages,voice_ms FROM xp_activity_summary WHERE ${condition}
            )
        `,
        )
        .get(...values, ...values);
    }
    const { firstDay, lastDay } = statsPeriod(days, timestamp);
    const values = [guildId, firstDay, lastDay];
    if (userId) values.push(userId);
    return this.database
      .prepare(
        `
      SELECT COALESCE(SUM(messages), 0) AS messages,
        COALESCE(SUM(voice_ms), 0) AS voiceMs,
        ROUND(COALESCE(SUM(xp_milli), 0) / 1000.0) AS earnedXp,
        COUNT(DISTINCT user_id) AS participants
      FROM xp_daily WHERE guild_id = ? AND day BETWEEN ? AND ?
      ${userId ? 'AND user_id = ?' : ''}
    `,
      )
      .get(...values);
  }

  close() {
    this.database.close();
    this.closed = true;
  }
}
