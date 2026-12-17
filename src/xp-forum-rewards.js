import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { enqueueLevelRoles } from './xp-level-roles.js';
import { XP_KO } from './xp-locale-ko.js';

export const FORUM_REWARD_LIMITS = Object.freeze({
  forums: 20,
  tiers: 20,
  adminRoles: 20,
  count: 1000,
  xp: 1000000,
});
const DISCORD_EPOCH = 1420070400000n;
const AUDIT_INTERVAL_MS = 6 * 3600000;
const SIGNAL_DELAY_MS = 4000;
const REACTION_DELAY_MS = 5 * 60000;
const RETRY_DELAY_MS = 60000;
const ACCESS_CACHE_MS = 600000;
const MAX_REACTION_PAGES = 20;
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const mediaName =
  /\.(?:png|jpe?g|gif|webp|avif|heic|heif|bmp|tiff?|mp4|mov|webm|m4v|mkv|avi|wmv|flv|mpeg|mpg|3gp|3g2|ogv)$/i;

export function snowflakeTime(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

export function forumPostHasMedia(message) {
  return (
    (message.attachments ?? []).some(
      (file) =>
        /^(?:image|video)\//i.test(String(file.content_type ?? '')) ||
        mediaName.test(String(file.filename ?? '')),
    ) ||
    (message.embeds ?? []).some((embed) =>
      ['image', 'gifv', 'video'].includes(embed.type),
    )
  );
}

export function forumRewardSettings(store, guildId) {
  return store.settings(guildId, 'forumrewards').value;
}

export function forumRewardRoleIds(store, guildId) {
  const ids = new Set(
    forumRewardSettings(store, guildId).forums.flatMap((forum) =>
      forum.tiers.map((tier) => tier.roleId).filter(Boolean),
    ),
  );
  for (const row of store.database
    .prepare(
      'SELECT DISTINCT role_id FROM xp_forum_rewards WHERE guild_id = ? AND role_id IS NOT NULL',
    )
    .all(guildId))
    ids.add(row.role_id);
  return [...ids];
}

export function memberForumRoleIds(store, guildId, userId) {
  return store.database
    .prepare(
      'SELECT DISTINCT role_id FROM xp_forum_rewards WHERE guild_id = ? AND user_id = ? AND role_id IS NOT NULL',
    )
    .all(guildId, userId)
    .map((row) => row.role_id);
}

export function isForumRewardRole(store, guildId, roleId) {
  return forumRewardRoleIds(store, guildId).includes(roleId);
}

// Earned roles stay tied to the achievement; only the per-forum display mode is read from current settings.
function desiredForumRoleIds(store, guildId, userId) {
  const rows = store.database
    .prepare(
      `SELECT forum_id, threshold, role_id FROM xp_forum_rewards
       WHERE guild_id = ? AND user_id = ? AND revoked_at IS NULL AND role_id IS NOT NULL`,
    )
    .all(guildId, userId);
  const highestForums = new Set(
    forumRewardSettings(store, guildId)
      .forums.filter((forum) => forum.roleMode === 'highest')
      .map((forum) => forum.channelId),
  );
  const desired = new Set();
  const highest = new Map();
  for (const row of rows) {
    if (!highestForums.has(row.forum_id)) desired.add(row.role_id);
    else if (
      !highest.has(row.forum_id) ||
      row.threshold > highest.get(row.forum_id).threshold
    )
      highest.set(row.forum_id, row);
  }
  for (const row of highest.values()) desired.add(row.role_id);
  return desired;
}

export function forumRoleDesired(store, guildId, userId, roleId) {
  return desiredForumRoleIds(store, guildId, userId).has(roleId);
}

export function validateForumRewardSettings(value, isObject) {
  const tierKeys = ['count', 'roleId', 'xp'];
  const forumKeys = ['addedAt', 'channelId', 'roleMode', 'tiers'];
  const forums = value.forums;
  const hasUniqueRoles = (forum) => {
    const roles = forum.tiers.map((tier) => tier?.roleId).filter(Boolean);
    return new Set(roles).size === roles.length;
  };
  return (
    typeof value.enabled === 'boolean' &&
    Array.isArray(value.adminRoleIds) &&
    value.adminRoleIds.length <= FORUM_REWARD_LIMITS.adminRoles &&
    new Set(value.adminRoleIds).size === value.adminRoleIds.length &&
    value.adminRoleIds.every(snowflake) &&
    Array.isArray(forums) &&
    forums.length <= FORUM_REWARD_LIMITS.forums &&
    new Set(forums.map((forum) => forum?.channelId)).size === forums.length &&
    forums.every(
      (forum) =>
        isObject(forum) &&
        Object.keys(forum).every((key) => forumKeys.includes(key)) &&
        snowflake(forum.channelId) &&
        ['keep', 'highest'].includes(forum.roleMode) &&
        (forum.addedAt === undefined ||
          (Number.isSafeInteger(forum.addedAt) && forum.addedAt >= 0)) &&
        Array.isArray(forum.tiers) &&
        forum.tiers.length >= 1 &&
        forum.tiers.length <= FORUM_REWARD_LIMITS.tiers &&
        hasUniqueRoles(forum) &&
        forum.tiers.every(
          (tier, index) =>
            isObject(tier) &&
            Object.keys(tier).sort().join(',') === tierKeys.join(',') &&
            Number.isSafeInteger(tier.count) &&
            tier.count >= 1 &&
            tier.count <= FORUM_REWARD_LIMITS.count &&
            (index === 0 || tier.count > forum.tiers[index - 1].count) &&
            Number.isSafeInteger(tier.xp) &&
            tier.xp >= 0 &&
            tier.xp <= FORUM_REWARD_LIMITS.xp &&
            (tier.roleId === null || snowflake(tier.roleId)) &&
            (tier.xp > 0 || tier.roleId !== null),
        ),
    )
  );
}

export function stampForumRewardSettings(value, current, timestamp) {
  const enabling = value.enabled && !current.enabled;
  return {
    ...value,
    forums: value.forums.map((forum) => {
      const previous = current.forums.find(
        (item) => item.channelId === forum.channelId,
      );
      return {
        ...forum,
        addedAt:
          !enabling && previous?.addedAt !== undefined
            ? previous.addedAt
            : timestamp,
      };
    }),
  };
}

export class XpForumRewards {
  constructor(economy) {
    this.economy = economy;
    this.store = economy.store;
    this.db = economy.db;
    this.guildId = economy.guildId;
    this.signals = new Map();
    this.running = null;
    this.access = null;
    this.lastAudit = 0;
  }

  get clock() {
    return this.economy.clock;
  }

  settings() {
    return forumRewardSettings(this.store, this.guildId);
  }

  signal(postId, parentId = null, { content = false } = {}) {
    if (!snowflake(postId)) return;
    const config = this.settings();
    if (!config.enabled) return;
    if (
      parentId &&
      !config.forums.some((forum) => forum.channelId === parentId) &&
      !this.tracked(postId)
    )
      return;
    // Reactions are batched per post; edits and deletions stay prompt for revocation.
    const due = this.clock() + (content ? SIGNAL_DELAY_MS : REACTION_DELAY_MS);
    const current = this.signals.get(postId);
    this.signals.set(postId, {
      due: Math.min(current?.due ?? Infinity, due),
      content: Boolean(current?.content || content),
    });
    if (this.signals.size > 5000)
      this.signals.delete(this.signals.keys().next().value);
  }

  awardedThresholds(postId) {
    return new Set(
      this.db
        .prepare(
          'SELECT threshold FROM xp_forum_rewards WHERE guild_id = ? AND post_id = ?',
        )
        .all(this.guildId, postId)
        .map((row) => row.threshold),
    );
  }

  completed(tracked, config) {
    const forum = config.forums.find(
      (item) => item.channelId === tracked.forum_id,
    );
    if (!forum) return false;
    const awarded = this.awardedThresholds(tracked.post_id);
    return forum.tiers.every((tier) => awarded.has(tier.count));
  }

  tracked(postId) {
    return this.db
      .prepare(
        'SELECT * FROM xp_forum_posts WHERE guild_id = ? AND post_id = ?',
      )
      .get(this.guildId, postId);
  }

  status() {
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS posts,
           COALESCE(SUM(CASE WHEN state = 'revoked' THEN 1 ELSE 0 END), 0) AS revoked
         FROM xp_forum_posts WHERE guild_id = ?`,
      )
      .get(this.guildId);
    const recent = this.db
      .prepare(
        `SELECT post_id AS postId, threshold, user_id AS userId, forum_id AS forumId,
           xp, role_id AS roleId, awarded_at AS awardedAt, revoked_at AS revokedAt,
           recovered_xp AS recoveredXp, shortfall_xp AS shortfallXp
         FROM xp_forum_rewards WHERE guild_id = ?
         ORDER BY COALESCE(revoked_at, awarded_at) DESC LIMIT 20`,
      )
      .all(this.guildId);
    return {
      contentAccess: this.access?.value ?? null,
      pending: this.signals.size,
      posts: counts.posts,
      revoked: counts.revoked,
      recent: this.store.withMemberNames(this.guildId, recent),
    };
  }

  tick() {
    if (this.running) return this.running;
    this.running = this.run()
      .catch((error) =>
        recordXpDiagnostic(
          this.store,
          this.guildId,
          { source: 'forum', code: 'FORUM_REWARD_FAILED', level: 'error' },
          error,
        ),
      )
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  available() {
    return !this.economy.closed && this.economy.isAvailable();
  }

  async contentAccess(fresh = false) {
    if (!fresh && this.access && this.access.expiresAt > this.clock())
      return this.access.value;
    const value = await this.economy.discord.messageContentAccess();
    if (!value && this.access?.value !== false)
      recordXpDiagnostic(this.store, this.guildId, {
        source: 'forum',
        code: 'FORUM_CONTENT_INTENT_MISSING',
        level: 'warning',
      });
    this.access = { value, expiresAt: this.clock() + ACCESS_CACHE_MS };
    return value;
  }

  async run() {
    if (
      !this.available() ||
      !this.settings().enabled ||
      this.store.botStatus(this.guildId).paused
    )
      return;
    const now = this.clock();
    let [postId, signal] =
      [...this.signals].find(([, item]) => item.due <= now) ?? [];
    if (!postId && now - this.lastAudit >= 10000) {
      this.lastAudit = now;
      postId = this.db
        .prepare(
          `SELECT post_id FROM xp_forum_posts WHERE guild_id = ? AND state = 'active'
           AND next_check_at <= ? ORDER BY next_check_at, post_id LIMIT 1`,
        )
        .get(this.guildId, now)?.post_id;
    }
    if (!postId) return;
    if (!(await this.contentAccess())) return;
    this.signals.delete(postId);
    try {
      await this.check(postId, signal?.content ?? true);
    } catch (error) {
      if (this.tracked(postId))
        this.db
          .prepare(
            'UPDATE xp_forum_posts SET next_check_at = ?, attempts = attempts + 1 WHERE guild_id = ? AND post_id = ?',
          )
          .run(this.clock() + RETRY_DELAY_MS, this.guildId, postId);
      else
        this.signals.set(postId, {
          due: this.clock() + RETRY_DELAY_MS,
          content: signal?.content ?? true,
        });
      recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'forum',
          code: 'FORUM_REWARD_CHECK_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          channelId: postId,
        },
        error,
      );
    }
  }

  async check(postId, content = true) {
    const config = this.settings();
    const tracked = this.tracked(postId);
    if (tracked?.state === 'revoked') return;
    // Rewards are never revoked for fewer reactions, so finished posts skip reaction-only checks.
    if (!content && tracked && this.completed(tracked, config)) return;
    const post = await this.economy.discord.forumPost(postId);
    if (!this.available()) throw new XpError('UNAVAILABLE');
    if (post.deleted) {
      if (tracked)
        this.revoke(
          tracked,
          'POST_DELETED',
          await this.roleNames(postId, this.activeRoleIds(postId)),
        );
      return;
    }
    const forumId = tracked?.forum_id ?? post.parentId;
    const forum = config.forums.find((item) => item.channelId === forumId);
    if (!forum || post.authorBot) return this.checked(tracked);
    if (!post.hasMedia) {
      // Without Message Content access Discord hides attachments; never revoke on that basis.
      if (tracked && (await this.contentAccess(true)))
        this.revoke(
          this.tracked(postId),
          'MEDIA_REMOVED',
          await this.roleNames(postId, this.activeRoleIds(postId)),
        );
      return;
    }
    if (!tracked && snowflakeTime(postId) < (forum.addedAt ?? Infinity)) return;
    const awarded = this.awardedThresholds(postId);
    const pending = forum.tiers.filter((tier) => !awarded.has(tier.count));
    if (!pending.length) return this.checked(tracked);
    const count = await this.reactionCount(post, pending[0].count);
    const reached = pending.filter((tier) => tier.count <= count);
    if (reached.length)
      this.award(
        post,
        forum,
        reached,
        count,
        await this.roleNames(
          postId,
          reached.map((tier) => tier.roleId),
        ),
      );
    this.checked(this.tracked(postId));
  }

  activeRoleIds(postId) {
    return this.db
      .prepare(
        'SELECT role_id FROM xp_forum_rewards WHERE guild_id = ? AND post_id = ? AND revoked_at IS NULL AND role_id IS NOT NULL',
      )
      .all(this.guildId, postId)
      .map((row) => row.role_id);
  }

  // Notices show plain role names; a failed lookup falls back to a generic label.
  async roleNames(postId, roleIds) {
    if (!roleIds.some(Boolean)) return new Map();
    try {
      const roles = await this.economy.discord.roles({ cached: true });
      return new Map(roles.map((role) => [role.id, role.name]));
    } catch (error) {
      recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'forum',
          code: 'FORUM_NOTICE_ROLE_NAMES_FAILED',
          level: 'warning',
          channelId: postId,
        },
        error,
      );
      return new Map();
    }
  }

  roleLabels(roleIds, names) {
    return roleIds
      .filter(Boolean)
      .map((id) => names.get(id) ?? XP_KO.forumNoticeUnknownRole);
  }

  checked(tracked) {
    if (!tracked) return;
    this.db
      .prepare(
        'UPDATE xp_forum_posts SET checked_at = ?, next_check_at = ?, attempts = 0 WHERE guild_id = ? AND post_id = ?',
      )
      .run(
        this.clock(),
        this.clock() + AUDIT_INTERVAL_MS,
        this.guildId,
        tracked.post_id,
      );
  }

  async reactionCount(post, minimum) {
    let best = 0;
    for (const reaction of post.reactions) {
      if (reaction.count < minimum || reaction.count <= best) continue;
      const users = new Set();
      for (const type of reaction.burst ? [0, 1] : [0]) {
        let after;
        for (let page = 0; page < MAX_REACTION_PAGES; page += 1) {
          const batch = await this.economy.discord.reactionUsers(
            post.id,
            reaction.emoji,
            { type, after },
          );
          for (const user of batch)
            if (!user.bot && user.id !== post.authorId) users.add(user.id);
          if (batch.length < 100) break;
          after = batch.at(-1).id;
        }
      }
      best = Math.max(best, users.size);
    }
    return best;
  }

  award(post, forum, tiers, reactionCount, roleNames = new Map()) {
    if (!this.available()) throw new XpError('UNAVAILABLE');
    const userId = post.authorId;
    const timestamp = this.clock();
    if (!this.store.member(this.guildId, userId)?.active) return;
    if (this.economy.activeGames.has(userId))
      throw new XpError('GAME_IN_PROGRESS');
    const logs = [];
    this.store.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO xp_forum_posts
             (guild_id, post_id, forum_id, author_id, state, next_check_at, created_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          this.guildId,
          post.id,
          forum.channelId,
          userId,
          timestamp + AUDIT_INTERVAL_MS,
          timestamp,
        );
      for (const tier of tiers) {
        const inserted = this.db
          .prepare(
            `INSERT OR IGNORE INTO xp_forum_rewards
               (guild_id, post_id, threshold, user_id, forum_id, xp, role_id, awarded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            this.guildId,
            post.id,
            tier.count,
            userId,
            forum.channelId,
            tier.xp,
            tier.roleId,
            timestamp,
          );
        if (!inserted.changes) continue;
        if (tier.xp > 0)
          this.store.applyXp(this.guildId, userId, tier.xp * 1000, {
            key: `forum:${post.id}:${tier.count}`,
            kind: 'forum_reward',
            timestamp,
          });
        const details = {
          userId,
          forumId: forum.channelId,
          threshold: tier.count,
          reactionCount,
          amountXp: tier.xp || null,
          roleId: tier.roleId,
        };
        this.audit('forum.reward', { postId: post.id, ...details });
        logs.push([
          `forum:${post.id}:${tier.count}:reward`,
          'forumReward',
          details,
        ]);
        this.economy.logs.enqueueNotice(
          `forum:${post.id}:${tier.count}:notice`,
          post.id,
          {
            content: XP_KO.forumRewardNotice(
              userId,
              tier.count,
              tier.xp,
              this.roleLabels([tier.roleId], roleNames),
            ),
            allowed_mentions: { parse: [], users: [userId] },
          },
        );
      }
      const roleIds = tiers.map((tier) => tier.roleId).filter(Boolean);
      if (roleIds.length)
        enqueueLevelRoles(this.store, this.guildId, userId, timestamp, roleIds);
    });
    for (const [key, title, details] of logs)
      this.economy.logs.enqueue('forum', key, title, details, {
        id: post.id,
        channelId: post.id,
      });
  }

  revoke(tracked, reason, roleNames = new Map()) {
    if (!this.available()) throw new XpError('UNAVAILABLE');
    const userId = tracked.author_id;
    if (this.economy.activeGames.has(userId))
      throw new XpError('GAME_IN_PROGRESS');
    const timestamp = this.clock();
    let log = null;
    this.store.transaction(() => {
      const rows = this.db
        .prepare(
          'SELECT * FROM xp_forum_rewards WHERE guild_id = ? AND post_id = ? AND revoked_at IS NULL ORDER BY threshold',
        )
        .all(this.guildId, tracked.post_id);
      const roleIds = [
        ...new Set(rows.map((row) => row.role_id).filter(Boolean)),
      ];
      const heldRewards = roleIds.length
        ? desiredForumRoleIds(this.store, this.guildId, userId)
        : new Set();
      let recoveredXp = 0;
      let shortfallXp = 0;
      for (const row of rows) {
        const member = this.store.member(this.guildId, userId);
        const available = member?.active
          ? Math.floor(member.xp_milli / 1000)
          : 0;
        const recovered = Math.min(row.xp, available);
        if (recovered > 0)
          this.store.applyXp(this.guildId, userId, -recovered * 1000, {
            key: `forum-revoke:${row.post_id}:${row.threshold}`,
            kind: 'forum_revoke',
            timestamp,
          });
        recoveredXp += recovered;
        shortfallXp += row.xp - recovered;
        this.db
          .prepare(
            `UPDATE xp_forum_rewards SET revoked_at = ?, recovered_xp = ?, shortfall_xp = ?
             WHERE guild_id = ? AND post_id = ? AND threshold = ?`,
          )
          .run(
            timestamp,
            recovered,
            row.xp - recovered,
            this.guildId,
            row.post_id,
            row.threshold,
          );
      }
      this.db
        .prepare(
          `UPDATE xp_forum_posts SET state = 'revoked', revoked_at = ?, revoke_reason = ?
           WHERE guild_id = ? AND post_id = ?`,
        )
        .run(timestamp, reason, this.guildId, tracked.post_id);
      if (roleIds.length)
        enqueueLevelRoles(this.store, this.guildId, userId, timestamp, roleIds);
      if (!rows.length) return;
      const details = {
        userId,
        forumId: tracked.forum_id,
        reason: `FORUM_${reason}`,
        recoveredXp,
        shortfallXp: shortfallXp || null,
        roleIds: roleIds.length ? roleIds : null,
      };
      this.audit('forum.revoke', { postId: tracked.post_id, ...details });
      log = details;
      const remainingRewards = heldRewards.size
        ? desiredForumRoleIds(this.store, this.guildId, userId)
        : new Set();
      const labels = this.roleLabels(
        roleIds.filter(
          (id) => heldRewards.has(id) && !remainingRewards.has(id),
        ),
        roleNames,
      );
      if (recoveredXp > 0 || labels.length)
        this.economy.logs.enqueueNotice(
          `forum:${tracked.post_id}:revoke:notice`,
          tracked.post_id,
          {
            content: XP_KO.forumRevokeNotice(reason, recoveredXp, labels),
            allowed_mentions: { parse: [] },
          },
        );
    });
    if (!log) return;
    const mentions = log.shortfallXp ? this.settings().adminRoleIds : [];
    this.economy.logs.enqueue(
      'forum',
      `forum:${tracked.post_id}:revoke`,
      'forumRevoke',
      log,
      { id: tracked.post_id, channelId: tracked.post_id },
      mentions,
    );
  }

  audit(action, details) {
    this.db
      .prepare(
        'INSERT INTO xp_audit (guild_id, actor_id, action, details_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        this.guildId,
        'system',
        action,
        JSON.stringify(details),
        this.clock(),
      );
  }
}
