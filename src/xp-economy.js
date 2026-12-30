import { randomInt, randomUUID, createHash } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import {
  pendingLevelRoleIds,
  scheduleLevelRoleSync,
  sweepLevelRoles,
  runLevelRoleJob,
} from './xp-level-roles.js';
import { XP_OWNER_ID, canManage, validateXpSettings } from './xp-settings.js';
import {
  drawGame,
  gameItems,
  gameRtp,
  GAME_EXECUTION_TIMEOUT_MS,
  validateWheelAnimationFrames,
  XP_GAMES,
  XP_PVP_GAMES,
  roundedXpFeeMilli,
} from './xp-games.js';
import { XpRaffles } from './xp-raffles.js';
import { assertSafeShopRole, isUnsafeShopRole } from './xp-role-policy.js';
import { XpForumRewards, forumRewardRoleIds } from './xp-forum-rewards.js';
import { XpQuiz, quizRewardRoleIds } from './xp-quiz.js';
import { SANTA_REWARD_ROLE_ID } from './xp-santa.js';
import { XpLogs } from './xp-logs.js';
import { XpPvp } from './xp-pvp.js';
import { XpRps } from './xp-rps.js';
import { XpBotControl } from './xp-bot-control.js';
import { assertXpRequestEpoch } from './xp-data-epoch.js';
import { assertXpRequestAge } from './xp-history.js';
import { XpCasinoBan } from './xp-casino-ban.js';
import { XpPersonalRoles } from './xp-personal-roles.js';
import { XpSanctions } from './xp-sanctions.js';

const fail = (code) => {
  throw new XpError(code);
};
const integer = (value, min = 1, max = 1000000000) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const userIdValid = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const object = (value) =>
  value && typeof value === 'object' && !Array.isArray(value);
const readActions = new Set([
  'shop.menu',
  'shop.list',
  'orders.list',
  'nickname.status',
  'levelroles.status',
  'admin.summary',
  'game.odds',
  'game.records',
  'casinoban.list',
  'personalroles.status',
  'sanctions.list',
  'sanctions.history',
]);
const xpActions = new Set([
  'purchase',
  'order.review',
  'xp.adjust',
  'xp.adjustRole.preview',
  'xp.adjustRole',
  'gift.send',
  'game.play',
  'casinoban.release',
  'pvp.create',
  'pvp.select',
  'pvp.join',
  'pvp.decide',
  'pvp.cancel',
  'rps.start',
  'rps.choose',
  'rps.double',
  'rps.stop',
  'raffle.start',
  'raffle.join',
  'raffle.finish',
]);
const isAppliedName = (saved, nickname) =>
  Boolean(
    saved && saved.applied_name !== null && saved.applied_name === nickname,
  );
const isDesiredName = (saved, nickname) =>
  Boolean(
    saved &&
    (saved.desired_name !== null || saved.state === 'processing') &&
    saved.desired_name === nickname,
  );
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nicknameBase = (name, template, appliedPrefix = null) => {
  const templates = [template, '[lv.{레벨}]'];
  const patterns = templates.map(
    (value) =>
      new RegExp(
        `^${value.split('{레벨}').map(escapePattern).join('[0-9]+')}(?:\\s+|$)`,
        'iu',
      ),
  );
  if (appliedPrefix)
    patterns.push(
      new RegExp(`^${escapePattern(appliedPrefix)}(?:\\s+|$)`, 'u'),
    );
  let base = name;
  for (;;) {
    const next = patterns.reduce(
      (value, pattern) => value.replace(pattern, ''),
      base,
    );
    if (next === base) return base;
    base = next;
  }
};
const canonical = (value) => JSON.stringify(normalize(value));
function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (object(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalize(value[key])]),
    );
  return value;
}
const cursor = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!integer(parsed)) fail('INVALID_CURSOR');
  return parsed;
};
const validateAdjustment = (input) => {
  if (
    !integer(input.amount, input.operation === 'set' ? 0 : 1) ||
    !['add', 'remove', 'set'].includes(input.operation) ||
    typeof input.reason !== 'string' ||
    !input.reason.trim() ||
    input.reason.length > 500
  )
    fail('INVALID_TRANSACTION');
};
const productShape = (row) => ({
  id: String(row.id),
  version: row.version,
  title: row.title,
  description: row.description,
  roleId: row.role_id,
  priceXp: row.price_xp,
  enabled: Boolean(row.enabled),
  sortOrder: row.sort_order,
  categoryId: row.category_id,
  roleLocked: Boolean(row.role_locked),
});
const orderShape = (row) => ({
  id: row.id,
  userId: row.user_id,
  productId: String(row.product_id),
  product: JSON.parse(row.snapshot_json),
  roleId: row.role_id,
  amountXp: row.amount_milli / 1000,
  state: row.state,
  status: row.state,
  attempts: row.attempts,
  errorCode: row.error_code,
  refundXp: row.refund_milli / 1000,
  generation: row.generation,
  resetVersion: row.reset_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class XpEconomy {
  constructor(
    store,
    {
      guildId,
      discord,
      clock = Date.now,
      rng = randomInt,
      visualRng = randomInt,
      isAvailable = () => true,
      nicknamePaused = false,
    },
  ) {
    this.store = store;
    this.db = store.database;
    this.guildId = guildId;
    this.discord = discord;
    this.clock = clock;
    this.rng = rng;
    this.visualRng = visualRng;
    this.isAvailable = isAvailable;
    this.nicknamePaused = nicknamePaused;
    this.closed = false;
    this.running = null;
    this.activeOrders = new Map();
    this.activeGames = new Map();
    this.operations = new Set();
    this.botControl = new XpBotControl(this);
    this.raffles = new XpRaffles(this);
    this.pvp = new XpPvp(this);
    this.casino = new XpCasinoBan(this);
    this.rps = new XpRps(this);
    this.logs = new XpLogs(store, {
      guildId,
      discord,
      clock,
      isAvailable: () => !this.closed && this.isAvailable(),
    });
    this.forum = new XpForumRewards(this);
    this.quiz = new XpQuiz(this);
    this.personalRoles = new XpPersonalRoles(this);
    this.store.onMemberRolesChanged = ({
      guildId,
      userId,
      addedRoleIds,
      removedRoleIds,
    }) => {
      if (guildId === this.guildId)
        if (this.db.inTransaction)
          queueMicrotask(() =>
            this.personalRoleChanged(userId, addedRoleIds, removedRoleIds),
          );
        else this.personalRoleChanged(userId, addedRoleIds, removedRoleIds);
    };
    this.sanctions = new XpSanctions(this);
  }

  personalRoleChanged(userId, addedRoleIds, removedRoleIds) {
    try {
      this.personalRoles.rolesChanged(userId, addedRoleIds, removedRoleIds);
    } catch (error) {
      this.personalRoles.diagnostic(
        'PERSONAL_ROLE_WELCOME_QUEUE_FAILED',
        error,
        userId,
      );
    }
  }

  assertAvailable() {
    if (this.closed || !this.isAvailable()) fail('UNAVAILABLE');
  }

  async trusted(userId, { cached = false } = {}) {
    if (!userIdValid(userId)) fail('INVALID_MEMBER');
    this.assertAvailable();
    const observedAt = this.clock();
    const rolesRevision = this.store.memberRoleRevision(this.guildId, userId);
    const member = await this.discord.member(userId, { cached });
    this.assertAvailable();
    if (!member || member.bot || member.userId !== userId)
      fail('INVALID_MEMBER');
    this.assertGeneration(member);
    const rolesCurrent =
      rolesRevision === this.store.memberRoleRevision(this.guildId, userId);
    if (Array.isArray(member.roleIds))
      this.store.observeMemberRoles(
        this.guildId,
        userId,
        member.roleIds,
        observedAt,
        rolesRevision,
      );
    if (rolesCurrent) this.casino.observe(member);
    return member;
  }

  assertGeneration(member, expected = null) {
    const stored = this.store.member(this.guildId, member.userId);
    if (
      !stored?.active ||
      (stored.joined_at !== null && stored.joined_at !== member.joinedAt) ||
      (expected &&
        (stored.generation !== expected.generation ||
          stored.reset_version !== expected.reset_version))
    )
      fail('STALE_MEMBER');
    return stored;
  }

  allowed(actor, permission) {
    if (
      !canManage(
        actor.userId,
        actor.roleIds,
        this.store.settings(this.guildId, 'access').value,
        permission,
      )
    )
      fail('FORBIDDEN');
  }

  audit(actorId, action, details) {
    const record = this.db
      .prepare(
        'INSERT INTO xp_audit (guild_id, actor_id, action, details_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(this.guildId, actorId, action, canonical(details), this.clock());
    if (action === 'gift')
      this.logs.enqueue('gift', `audit:${record.lastInsertRowid}`, 'gift', {
        actorId,
        ...details,
      });
    if (
      [
        'personalroles.purchase',
        'personalroles.promotion',
        'personalroles.creation',
      ].includes(action)
    )
      this.logs.enqueue(
        'personalRolePurchase',
        `audit:${record.lastInsertRowid}`,
        details.state && details.state !== 'completed'
          ? 'personalRoleRefund'
          : 'personalRolePurchase',
        {
          actorId,
          userId: details.userId ?? actorId,
          roleId: details.roleId,
          personalRoleProduct:
            action === 'personalroles.promotion'
              ? 'promotion'
              : details.product,
          amountXp: details.amountXp,
          refundXp:
            details.state === 'refunded'
              ? details.amountXp
              : details.state === 'refund_forfeited'
                ? 0
                : undefined,
          personalRoleState: details.state ?? 'completed',
          maxRecipients: details.maxRecipients,
        },
      );
    if (
      [
        'personalroles.edit',
        'personalroles.give',
        'personalroles.remove',
        'personalroles.welcome.edit',
      ].includes(action)
    )
      this.logs.enqueue(
        'personalRoleManage',
        `audit:${record.lastInsertRowid}`,
        'personalRoleManage',
        {
          actorId,
          userId: details.userId,
          roleId: details.roleId,
          personalRoleAction: action,
          personalRoleFields: details.fields,
          personalRolePreviousName: details.previousName,
          personalRoleName: details.name,
          personalRoleColors: details.colors,
          personalRoleIcon: details.iconState,
          personalRoleState:
            action === 'personalroles.welcome.edit'
              ? details.enabled
                ? 'enabled'
                : 'disabled'
              : undefined,
          dedicatedChannelId: details.dedicatedChannelId,
        },
      );
    if (
      (action === 'xp.adjust' && !details.roleId) ||
      action === 'xp.adjustRole'
    ) {
      const ledger =
        action === 'xp.adjust'
          ? this.db
              .prepare('SELECT delta_milli FROM xp_ledger WHERE id = ?')
              .get(details.ledgerId)
          : null;
      this.logs.enqueue('xp', `audit:${record.lastInsertRowid}`, 'xp', {
        actorId,
        ...details,
        amountXp: details.amountXp ?? details.amount,
        ...(ledger ? { deltaXp: ledger.delta_milli / 1000 } : {}),
      });
    }
    if (action === 'raffle.finish' || action === 'raffle.cancel') {
      const announcement = this.db
        .prepare(
          'SELECT channel_id, message_id FROM xp_timed_raffles WHERE guild_id = ? AND id = ?',
        )
        .get(this.guildId, details.id);
      this.logs.enqueue(
        'raffle',
        `raffle:${details.id}:final`,
        action === 'raffle.finish' ? 'raffle' : 'cancelled',
        { actorId, ...details, raffleId: details.id },
        announcement?.message_id
          ? { id: announcement.message_id, channelId: announcement.channel_id }
          : null,
      );
    }
  }

  requestRecord(action, actor, input) {
    if (
      typeof input.key !== 'string' ||
      !/^[a-zA-Z0-9:_-]{1,120}$/.test(input.key)
    )
      fail('INVALID_KEY');
    assertXpRequestEpoch(this.db, this.guildId, input.key);
    const { key, ...body } = input;
    const fingerprint = createHash('sha256')
      .update(canonical(body))
      .digest('hex');
    const previous = this.db
      .prepare(
        'SELECT fingerprint, response_json, created_at FROM xp_requests WHERE guild_id = ? AND user_id = ? AND action = ? AND request_key = ?',
      )
      .get(this.guildId, actor.userId, action, key);
    assertXpRequestAge(this.db, key, this.clock(), previous?.created_at);
    if (previous && previous.fingerprint !== fingerprint)
      fail('TRANSACTION_CONFLICT');
    return {
      fingerprint,
      previous: previous ? JSON.parse(previous.response_json) : undefined,
    };
  }

  request(action, actor, input, work) {
    return this.store.transaction(() => {
      this.assertAvailable();
      if (xpActions.has(action))
        this.store.assertXpActive(this.guildId, actor.userId);
      this.assertGeneration(actor);
      const permission = {
        'products.save': 'shop.manage',
        'products.reorder': 'shop.manage',
        'xp.adjust': 'xp.adjust',
        'xp.adjustRole': 'xp.adjust',
        'order.review': 'orders.manage',
        'raffle.execute': 'raffle.execute',
      }[action];
      if (permission) this.allowed(actor, permission);
      const { fingerprint, previous } = this.requestRecord(
        action,
        actor,
        input,
      );
      if (previous !== undefined) return previous;
      const result = work();
      if (result?.then)
        throw new TypeError('Economy transactions must be synchronous.');
      this.db
        .prepare(
          'INSERT INTO xp_requests (guild_id, user_id, action, request_key, fingerprint, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          this.guildId,
          actor.userId,
          action,
          input.key,
          fingerprint,
          JSON.stringify(result),
          this.clock(),
        );
      return result;
    }, actor.userId);
  }

  change(userId, deltaMilli, kind, key, expected = null, gameLease = null) {
    return this.store.applyXp(this.guildId, userId, deltaMilli, {
      key,
      kind,
      timestamp: this.clock(),
      expectedGeneration: expected?.generation ?? null,
      expectedResetVersion: expected?.reset_version ?? null,
      gameLease,
    });
  }

  parseAmount(value, code) {
    if (typeof value === 'string' && value.length <= 32) {
      const text = value.trim().toLowerCase().replace(/\s+/g, ' ');
      if (['올인', 'all in', 'all'].includes(text)) return 'all';
      if (/^\d+$/.test(text)) value = Number(text);
    }
    if (!integer(value)) fail(code);
    return value;
  }

  resolveAmount(member, amount, max = 1000000000) {
    if (amount !== 'all') return amount;
    const reservation = this.store.gameReservation(
      this.guildId,
      member.user_id,
      member,
    );
    const available = Math.floor(
      (member.xp_milli - (reservation?.stakeMilli ?? 0)) / 1000,
    );
    if (available < 1) fail('INVALID_BALANCE');
    return Math.min(available, max);
  }

  async execute(action, userId, input = {}, presentGame = null) {
    if (this.botControl.changing && !readActions.has(action))
      fail('BOT_PAUSE_BUSY');
    if (xpActions.has(action)) this.store.assertXpActive(this.guildId, userId);
    const operation = this.executeAction(action, userId, input, presentGame);
    this.operations.add(operation);
    try {
      return await operation;
    } finally {
      this.operations.delete(operation);
    }
  }

  async executeAction(action, userId, input, presentGame) {
    if (!object(input)) fail('INVALID_TRANSACTION');
    if (action === 'game.play')
      return this.playGame(userId, input, presentGame);
    const actor = await this.trusted(userId, {
      cached: readActions.has(action),
    });
    if (action.startsWith('casinoban.'))
      return this.casino.execute(action, actor, input);
    switch (action) {
      case 'rps.start':
      case 'rps.choose':
      case 'rps.double':
      case 'rps.stop':
        return this.rps.execute(action.slice(4), actor, input, presentGame);
      case 'pvp.create':
      case 'pvp.select':
      case 'pvp.join':
      case 'pvp.decide':
      case 'pvp.cancel':
        return this.pvp.execute(action, actor, input);
      case 'game.records': {
        if (Object.keys(input).some((key) => !['userId', 'days'].includes(key)))
          fail('INVALID_TRANSACTION');
        if (
          Object.hasOwn(input, 'days') &&
          (!Number.isInteger(input.days) || input.days < 1 || input.days > 30)
        )
          fail('INVALID_PROFILE_PERIOD');
        const targetId = Object.hasOwn(input, 'userId')
          ? input.userId
          : actor.userId;
        if (targetId !== actor.userId)
          await this.trusted(targetId, { cached: true });
        return this.store.gameRecords(
          this.guildId,
          targetId,
          Object.hasOwn(input, 'days')
            ? { days: input.days, timestamp: this.clock() }
            : null,
        );
      }
      case 'game.odds':
        return this.gameOdds(input);
      case 'shop.list':
        return this.shop(actor, input);
      case 'shop.menu':
        return this.shop(actor, input, true);
      case 'orders.list':
        return this.orders(actor, input);
      case 'products.save':
        return this.saveProduct(actor, input);
      case 'products.remove':
        return this.removeProduct(actor, input);
      case 'products.reorder':
        return this.reorderProducts(actor, input);
      case 'purchase':
        return this.purchase(actor, input);
      case 'order.review':
        return this.reviewOrder(actor, input);
      case 'xp.adjust':
        return this.adjust(actor, input);
      case 'xp.adjustRole.preview':
        return this.adjustRolePreview(actor, input);
      case 'xp.adjustRole':
        return this.adjustRole(actor, input);
      case 'gift.send':
        return this.gift(actor, input);
      case 'raffle.start':
        return this.raffles.start(actor, input);
      case 'raffle.join':
        return this.raffles.join(actor, input);
      case 'raffle.finish':
        return this.raffles.finish(input.id, actor);
      case 'nickname.sync':
        return this.nicknameSync(actor, input);
      case 'nickname.status':
        return this.nicknameStatus(actor, input);
      case 'levelroles.sync':
        this.allowed(actor, 'levelroles.manage');
        return this.store.transaction(() => {
          scheduleLevelRoleSync(this.store, this.guildId);
          return { scheduled: true };
        });
      case 'levelroles.status':
        return this.nicknameStatus(actor, input, 'levelrole');
      case 'admin.summary':
        return this.summary(actor);
      case 'settings.update':
        return this.updateSettings(actor, input);
      case 'personalroles.status':
        return this.personalRoles.status(actor);
      case 'personalroles.review':
        return this.personalRoles.review(actor, input);
      case 'sanctions.list':
        this.allowed(actor, 'sanctions.manage');
        return this.sanctions.list(input);
      case 'sanctions.history':
        this.allowed(actor, 'sanctions.manage');
        return this.sanctions.history(input);
      case 'sanctions.retry':
        return this.sanctions.retry(actor, input.id);
      default:
        fail('INVALID_ACTION');
    }
  }

  gameOdds(input) {
    const { game = 'slots' } = input;
    if (
      !integer(input.id, 1, Number.MAX_SAFE_INTEGER) ||
      !['slots', 'wheel'].includes(game) ||
      Object.keys(input).some((key) => !['id', 'game'].includes(key))
    )
      fail('INVALID_GAME_ROUND');
    const round = this.db
      .prepare(
        'SELECT id, amount_xp FROM xp_game_rounds WHERE guild_id = ? AND id = ? AND game = ?',
      )
      .get(this.guildId, input.id, game);
    if (!round) fail('INVALID_GAME_ROUND');
    const settings = this.store.settings(this.guildId, 'games');
    return {
      id: round.id,
      amountXp: round.amount_xp,
      settingsVersion: settings.version,
      config: settings.value[game],
    };
  }

  async playGame(userId, input, present) {
    if (!userIdValid(userId)) fail('INVALID_MEMBER');
    if (present !== null && typeof present !== 'function')
      fail('INVALID_TRANSACTION');
    this.assertAvailable();
    this.assertGameIdle(userId);
    const previous = this.activeGames.get(userId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.controller.abort();
    }
    const lease = {
      expiresAt: this.clock() + GAME_EXECUTION_TIMEOUT_MS,
      controller: new AbortController(),
      timer: null,
    };
    this.activeGames.set(userId, lease);
    lease.timer = setTimeout(() => {
      lease.controller.abort();
      this.store.releaseGameXp(this.guildId, userId, lease);
      if (this.activeGames.get(userId) === lease)
        this.activeGames.delete(userId);
    }, GAME_EXECUTION_TIMEOUT_MS);
    lease.timer.unref();
    try {
      const actor = await this.trusted(userId);
      if (
        lease.controller.signal.aborted ||
        this.clock() >= lease.expiresAt ||
        this.activeGames.get(userId) !== lease
      )
        fail('GAME_TIMEOUT');
      const prepared = this.prepareGame(actor, input, lease);
      let result = prepared.receipt;
      const reveal = () => {
        if (result !== undefined) return result;
        this.assertAvailable();
        if (
          lease.controller.signal.aborted ||
          this.clock() >= lease.expiresAt ||
          this.activeGames.get(userId) !== lease
        )
          fail('GAME_TIMEOUT');
        result = this.game(actor, input, lease, prepared);
        this.store.releaseGameXp(this.guildId, userId, lease);
        return result;
      };
      if (present)
        await present(
          result ?? prepared.preview,
          lease.controller.signal,
          reveal,
        );
      return reveal();
    } finally {
      clearTimeout(lease.timer);
      this.store.releaseGameXp(this.guildId, userId, lease);
      if (this.activeGames.get(userId) === lease)
        this.activeGames.delete(userId);
    }
  }

  assertGameIdle(userId, ownLease = null) {
    const lease = this.activeGames.get(userId);
    if (lease && lease !== ownLease && this.clock() < lease.expiresAt)
      fail('GAME_IN_PROGRESS');
    const match = this.db
      .prepare(
        `
      SELECT id FROM xp_pvp_matches WHERE guild_id = ?
        AND (creator_id = ? OR opponent_id = ?)
        AND (state IN ('selection', 'waiting', 'draw') OR animation_until > ?)
      LIMIT 1
    `,
      )
      .get(this.guildId, userId, userId, this.clock());
    if (match) fail('GAME_IN_PROGRESS');
    if (
      this.db
        .prepare(
          "SELECT id FROM xp_rps_rounds WHERE guild_id=? AND user_id=? AND state IN ('choosing','revealing','draw') LIMIT 1",
        )
        .get(this.guildId, userId)
    )
      fail('GAME_IN_PROGRESS');
    for (const id of this.pvp.publishing.keys()) {
      const row = this.pvp.get(id);
      if ([row.creator_id, row.opponent_id].includes(userId))
        fail('GAME_IN_PROGRESS');
    }
  }

  gameTestMode(config, userId) {
    if (config.enabled) return false;
    if (userId !== XP_OWNER_ID) fail('DISABLED');
    return true;
  }

  async updateSettings(actor, input) {
    this.allowed(actor, `${input.section}.manage`);
    if (
      input.applyExisting !== undefined &&
      (input.section !== 'sanctions' ||
        typeof input.applyExisting !== 'boolean')
    )
      fail('INVALID_SETTINGS');
    if (input.section === 'personalroles') {
      const current = this.store.settings(this.guildId, 'personalroles');
      const value = validateXpSettings(
        'personalroles',
        input.patch,
        current.value,
      );
      const previous = new Set(
        current.value.owners.map((owner) => owner.userId),
      );
      const added = value.owners.filter((owner) => !previous.has(owner.userId));
      for (let index = 0; index < added.length; index += 5)
        await Promise.all(
          added
            .slice(index, index + 5)
            .map((owner) => this.trusted(owner.userId)),
        );
      const destinationIds = [
        ...value.channelIds,
        ...value.owners
          .map((owner) => owner.dedicatedChannelId)
          .filter(Boolean),
      ];
      const channels = destinationIds.length
        ? await this.discord.channels()
        : [];
      if (
        destinationIds.some(
          (channelId) =>
            !channels.some(
              (channel) => channel.id === channelId && channel.sendable,
            ),
        )
      )
        fail('PERSONAL_ROLE_CHANNEL');
    }
    if (input.section === 'logs') {
      const value = validateXpSettings(
        'logs',
        input.patch,
        this.store.settings(this.guildId, 'logs').value,
      );
      for (const channelId of new Set(
        Object.values(value).filter((id) => id !== null),
      )) {
        await this.discord.logChannel(channelId);
      }
    }
    if (input.section === 'forumrewards') {
      const value = validateXpSettings(
        'forumrewards',
        input.patch,
        this.store.settings(this.guildId, 'forumrewards').value,
      );
      const current = this.store
        .settings(this.guildId, 'forumrewards')
        .value.forums.map((forum) => forum.channelId);
      const added = value.forums.filter(
        (forum) => !current.includes(forum.channelId),
      );
      if (added.length) {
        const forums = await this.discord.forums();
        if (
          added.some(
            (forum) =>
              !forums.some(
                (item) => item.id === forum.channelId && item.readable,
              ),
          )
        )
          fail('FORUM_CHANNEL');
      }
    }
    const roles = ['logs', 'activity'].includes(input.section)
      ? undefined
      : await this.discord.roles();
    const currentActor = await this.trusted(actor.userId);
    const result = this.store.transaction(() => {
      const saved = this.store.updateSettings(
        this.guildId,
        input.section,
        input.patch,
        input.version,
        { ...currentActor, roles },
        this.clock(),
      );
      if (input.section === 'sanctions' && input.applyExisting)
        saved.queuedBans = this.sanctions.applyExisting(
          currentActor.userId,
          saved.version,
        );
      return saved;
    });
    if (input.section === 'quiz') this.quiz.requestCommandSync();
    return result;
  }

  async shop(actor, input, menu = false) {
    if (input.manage) this.allowed(actor, 'shop.manage');
    const settings = this.store.settings(this.guildId, 'shop').value;
    const categoryId = input.categoryId ?? null;
    if (
      categoryId !== null &&
      !settings.categories.some((category) => category.id === categoryId)
    )
      fail('INVALID_CATEGORY');
    let afterSort = -1000001;
    let afterId = 0;
    let menuAfter;
    let requestedPage;
    if (
      menu &&
      typeof input.after === 'string' &&
      input.after.startsWith('p')
    ) {
      const match = /^p(\d{1,7})$/.exec(input.after);
      if (!match || !integer(Number(match[1]), 1, 1000000))
        fail('INVALID_CURSOR');
      requestedPage = Number(match[1]);
    } else if (
      menu &&
      typeof input.after === 'string' &&
      input.after.startsWith('r')
    ) {
      const match = /^r(\d{1,7})\.(\d{17,20})\.(\d{1,16})$/.exec(input.after);
      if (
        !match ||
        !integer(Number(match[1]), 0, 1000000) ||
        !integer(Number(match[3]), 1)
      )
        fail('INVALID_CURSOR');
      menuAfter = {
        rolePosition: Number(match[1]),
        roleId: match[2],
        id: match[3],
      };
    } else if (input.after) {
      if (
        typeof input.after !== 'string' ||
        !/^-?\d{1,7}\.\d{1,16}$/.test(input.after)
      )
        fail('INVALID_CURSOR');
      [afterSort, afterId] = input.after.split('.').map(Number);
      if (!integer(afterSort, -1000000, 1000000) || !integer(afterId))
        fail('INVALID_CURSOR');
    }
    const productId =
      input.productId === undefined ? null : cursor(input.productId);
    const rows =
      menu && !settings.enabled
        ? []
        : this.db
            .prepare(
              `SELECT * FROM xp_products WHERE guild_id = ? AND removed_at IS NULL
      AND (? = 1 OR enabled = 1) AND (? IS NULL OR id = ?)
      AND (? IS NULL OR category_id = ?)
      ${
        menu
          ? ''
          : `AND (sort_order > ? OR (sort_order = ? AND id > ?))
      ORDER BY sort_order, id LIMIT 50`
      }`,
            )
            .all(
              this.guildId,
              Number(Boolean(input.manage)),
              productId,
              productId,
              categoryId,
              categoryId,
              ...(menu ? [] : [afterSort, afterSort, afterId]),
            );
    const roles = rows.length ? await this.discord.roles({ cached: true }) : [];
    this.assertAvailable();
    const roleNames = new Map(roles.map((role) => [role.id, role.name]));
    const roleDetails = new Map(roles.map((role) => [role.id, role]));
    let items = rows.map((row) => {
      this.assertCategory(row.category_id);
      const owned = actor.roleIds.includes(row.role_id);
      const pending = this.db
        .prepare(
          "SELECT 1 FROM xp_orders WHERE guild_id = ? AND user_id = ? AND role_id = ? AND state IN ('pending','processing','review') LIMIT 1",
        )
        .get(this.guildId, actor.userId, row.role_id);
      return {
        ...productShape(row),
        categoryName: settings.categories.find(
          (category) => category.id === row.category_id,
        )?.name,
        roleName: roleNames.get(row.role_id) ?? null,
        roleUnavailable: isUnsafeShopRole(
          roleDetails.get(row.role_id),
          this.guildId,
          this.store,
        ),
        purchased: owned,
        owned,
        pending: Boolean(pending),
      };
    });
    let nextCursor =
      rows.length === 50 ? `${rows.at(-1).sort_order}.${rows.at(-1).id}` : null;
    let pagination;
    if (menu) {
      const rolePosition = (roleId) => {
        const position = roleDetails.get(roleId)?.position;
        if (!integer(position, 0, 1000000)) fail('INVALID_ROLE_POSITION');
        return Number(position);
      };
      const compare = (a, b) =>
        b.rolePosition - a.rolePosition ||
        (BigInt(a.roleId) < BigInt(b.roleId)
          ? -1
          : BigInt(a.roleId) > BigInt(b.roleId)
            ? 1
            : 0) ||
        Number(a.id) - Number(b.id);
      items = items
        .filter((item) => !item.owned && !item.pending && !item.roleUnavailable)
        .map((item) => ({ ...item, rolePosition: rolePosition(item.roleId) }))
        .sort(compare);
      const pageCount = Math.max(1, Math.ceil(items.length / 25));
      if (!input.after && input.selectedProductId !== undefined) {
        const selectedId = cursor(input.selectedProductId);
        const selectedIndex = items.findIndex(
          (item) => Number(item.id) === selectedId,
        );
        if (selectedIndex >= 0)
          requestedPage = Math.floor(selectedIndex / 25) + 1;
      }
      if (!menuAfter && afterId && items.length) {
        const anchor = this.db
          .prepare(
            'SELECT role_id FROM xp_products WHERE guild_id = ? AND id = ?',
          )
          .get(this.guildId, afterId);
        if (!anchor || !roleDetails.has(anchor.role_id)) fail('INVALID_CURSOR');
        menuAfter = {
          rolePosition: rolePosition(anchor.role_id),
          roleId: anchor.role_id,
          id: String(afterId),
        };
      }
      let start = (Math.min(requestedPage ?? 1, pageCount) - 1) * 25;
      if (menuAfter) {
        const index = items.findIndex((item) => compare(item, menuAfter) > 0);
        start = index < 0 ? (pageCount - 1) * 25 : index;
      }
      pagination = {
        pageNumber: Math.min(pageCount, Math.ceil(start / 25) + 1),
        pageCount,
      };
      const hasMore = start + 25 < items.length;
      items = items.slice(start, start + 25);
      nextCursor = hasMore
        ? `r${items.at(-1).rolePosition}.${items.at(-1).roleId}.${items.at(-1).id}`
        : null;
    } else {
      items.sort(
        (a, b) => a.sortOrder - b.sortOrder || Number(a.id) - Number(b.id),
      );
    }
    return {
      items,
      nextCursor,
      ...pagination,
      profile: this.store.profile(this.guildId, actor.userId),
      levelFormula: this.store.settings(this.guildId, 'activity').value
        .levelFormula,
      enabled: settings.enabled,
      intro: settings.intro,
      categories: settings.categories,
    };
  }

  orders(actor, input) {
    if (input.manage) this.allowed(actor, 'orders.manage');
    const before = cursor(input.before) ?? Number.MAX_SAFE_INTEGER;
    const limit = input.limit ?? 50;
    if (!integer(limit, 1, 50)) fail('INVALID_CURSOR');
    const rows = this.db
      .prepare(
        `SELECT * FROM xp_orders WHERE guild_id = ? AND (? = 1 OR user_id = ?) AND id < ? ORDER BY id DESC LIMIT ?`,
      )
      .all(
        this.guildId,
        Number(Boolean(input.manage)),
        actor.userId,
        before,
        limit,
      );
    return {
      items: rows.map(orderShape),
      nextCursor: rows.length === limit ? rows.at(-1).id : null,
    };
  }

  assertSafeRole(roleId, roles) {
    const role = roles.find((item) => item.id === roleId);
    return assertSafeShopRole(role, this.guildId, this.store);
  }

  async saveProduct(actor, input) {
    this.allowed(actor, 'shop.manage');
    const product = input.product;
    if (
      !object(product) ||
      Object.keys(product).some(
        (key) =>
          ![
            'title',
            'description',
            'roleId',
            'priceXp',
            'enabled',
            'sortOrder',
            'categoryId',
          ].includes(key),
      ) ||
      typeof product.title !== 'string' ||
      !product.title.trim() ||
      product.title.length > 100 ||
      typeof product.description !== 'string' ||
      product.description.length > 4096 ||
      !userIdValid(product.roleId) ||
      !integer(product.priceXp, 1, 1000000000) ||
      typeof product.enabled !== 'boolean' ||
      !integer(product.sortOrder, -1000000, 1000000) ||
      typeof product.categoryId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(product.categoryId) ||
      !integer(input.version, 0)
    )
      fail('INVALID_PRODUCT');
    const id = input.id === undefined ? null : cursor(input.id);
    const roles = await this.discord.roles();
    actor = await this.trusted(actor.userId);
    const save = () => {
      this.allowed(actor, 'shop.manage');
      if (
        this.store
          .settings(this.guildId, 'levelroles')
          .value.rules.some((rule) => rule.roleId === product.roleId) ||
        pendingLevelRoleIds(this.store, this.guildId).includes(product.roleId)
      )
        fail('LEVEL_ROLE_CONFLICT');
      if (forumRewardRoleIds(this.store, this.guildId).includes(product.roleId))
        fail('FORUM_ROLE_CONFLICT');
      if (quizRewardRoleIds(this.store, this.guildId).includes(product.roleId))
        fail('QUIZ_ROLE_CONFLICT');
      if (product.roleId === SANTA_REWARD_ROLE_ID) fail('SANTA_ROLE_CONFLICT');
      this.assertCategory(product.categoryId);
      const previous = id
        ? this.db
            .prepare(
              'SELECT * FROM xp_products WHERE guild_id = ? AND id = ? AND removed_at IS NULL',
            )
            .get(this.guildId, id)
        : null;
      if ((id && !previous) || (previous?.version ?? 0) !== input.version)
        fail('PRODUCT_CONFLICT');
      if (product.enabled || !previous || previous.role_id !== product.roleId)
        this.assertSafeRole(product.roleId, roles);
      if (previous?.role_locked && previous.role_id !== product.roleId)
        fail('ROLE_LOCKED');
      const registeringRole = !previous || previous.role_id !== product.roleId;
      if (
        (registeringRole || product.enabled) &&
        this.db
          .prepare(
            'SELECT 1 FROM xp_products WHERE guild_id = ? AND role_id = ? AND id != ? AND (? = 1 OR enabled = 1)',
          )
          .get(this.guildId, product.roleId, id ?? 0, Number(registeringRole))
      )
        fail('DUPLICATE_ROLE');
      const version = (previous?.version ?? 0) + 1;
      let productId = id;
      if (id) {
        this.db
          .prepare(
            'UPDATE xp_products SET version = ?, title = ?, description = ?, role_id = ?, price_xp = ?, enabled = ?, sort_order = ?, category_id = ?, updated_at = ? WHERE id = ? AND guild_id = ?',
          )
          .run(
            version,
            product.title,
            product.description,
            product.roleId,
            product.priceXp,
            Number(product.enabled),
            product.sortOrder,
            product.categoryId,
            this.clock(),
            id,
            this.guildId,
          );
      } else {
        productId = Number(
          this.db
            .prepare(
              'INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, category_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .run(
              this.guildId,
              version,
              product.title,
              product.description,
              product.roleId,
              product.priceXp,
              Number(product.enabled),
              product.sortOrder,
              product.categoryId,
              this.clock(),
            ).lastInsertRowid,
        );
      }
      const saved = productShape(
        this.db
          .prepare('SELECT * FROM xp_products WHERE id = ?')
          .get(productId),
      );
      this.audit(actor.userId, 'product.save', {
        before: previous ? productShape(previous) : null,
        after: saved,
      });
      return { product: saved };
    };
    return input.key
      ? this.request('products.save', actor, input, save)
      : this.store.transaction(() => {
          this.assertGeneration(actor);
          return save();
        });
  }

  assertCategory(categoryId) {
    if (
      !this.store
        .settings(this.guildId, 'shop')
        .value.categories.some((category) => category.id === categoryId)
    )
      fail('INVALID_CATEGORY');
  }

  removeProduct(actor, input) {
    this.allowed(actor, 'shop.manage');
    const id = cursor(input.id);
    if (!id || !integer(input.version)) fail('INVALID_PRODUCT');
    return this.request('products.remove', actor, input, () => {
      this.allowed(actor, 'shop.manage');
      const previous = this.db
        .prepare(
          'SELECT * FROM xp_products WHERE guild_id = ? AND id = ? AND removed_at IS NULL',
        )
        .get(this.guildId, id);
      if (!previous || previous.version !== input.version)
        fail('PRODUCT_CONFLICT');
      const removedAt = this.clock();
      this.db
        .prepare(
          'UPDATE xp_products SET enabled = 0, version = version + 1, removed_at = ?, updated_at = ? WHERE guild_id = ? AND id = ?',
        )
        .run(removedAt, removedAt, this.guildId, id);
      this.audit(actor.userId, 'product.remove', {
        before: productShape(previous),
        removedAt,
      });
      return {
        productId: String(id),
        removed: true,
        version: previous.version + 1,
      };
    });
  }

  async reorderProducts(actor, input) {
    this.allowed(actor, 'shop.manage');
    if (
      !Array.isArray(input.items) ||
      !input.items.length ||
      input.items.some(
        (item) =>
          !object(item) ||
          Object.keys(item).some(
            (key) => !['id', 'version', 'categoryId'].includes(key),
          ) ||
          typeof item.id !== 'string' ||
          !/^[1-9]\d*$/.test(item.id) ||
          !integer(Number(item.id)) ||
          !integer(item.version) ||
          (item.categoryId !== undefined &&
            (typeof item.categoryId !== 'string' ||
              !/^[A-Za-z0-9_-]{1,80}$/.test(item.categoryId))),
      ) ||
      new Set(input.items.map((item) => item.id)).size !== input.items.length
    )
      fail('INVALID_PRODUCT');
    actor = await this.trusted(actor.userId);
    return this.request('products.reorder', actor, input, () => {
      const rows = this.db
        .prepare(
          'SELECT id, version, sort_order, category_id FROM xp_products WHERE guild_id = ? AND removed_at IS NULL ORDER BY sort_order, id',
        )
        .all(this.guildId);
      const byId = new Map(rows.map((row) => [String(row.id), row]));
      if (
        rows.length !== input.items.length ||
        input.items.some((item) => byId.get(item.id)?.version !== item.version)
      )
        fail('PRODUCT_CONFLICT');
      const categories = new Set(
        this.store
          .settings(this.guildId, 'shop')
          .value.categories.map((category) => category.id),
      );
      input.items.forEach((item) =>
        categories.has(item.categoryId ?? byId.get(item.id).category_id)
          ? undefined
          : fail('INVALID_CATEGORY'),
      );
      const update = this.db.prepare(
        'UPDATE xp_products SET sort_order = ?, category_id = ?, version = ?, updated_at = ? WHERE guild_id = ? AND id = ?',
      );
      const categoryOrders = new Map();
      const items = input.items.map((item) => {
        const row = byId.get(item.id);
        const categoryId = item.categoryId ?? row.category_id;
        const sortOrder = categoryOrders.get(categoryId) ?? 0;
        if (!integer(sortOrder, 0, 1000000)) fail('INVALID_PRODUCT');
        categoryOrders.set(categoryId, sortOrder + 1);
        const changed =
          row.sort_order !== sortOrder || row.category_id !== categoryId;
        const version = row.version + Number(changed);
        if (changed)
          update.run(
            sortOrder,
            categoryId,
            version,
            this.clock(),
            this.guildId,
            row.id,
          );
        return { id: item.id, version, sortOrder, categoryId };
      });
      this.audit(actor.userId, 'products.reorder', {
        before: rows.map((row) => ({
          id: String(row.id),
          version: row.version,
          sortOrder: row.sort_order,
          categoryId: row.category_id,
        })),
        after: items,
      });
      return { items };
    });
  }

  async purchase(actor, input) {
    const productId = cursor(input.productId);
    if (!productId || !integer(input.version)) fail('INVALID_PRODUCT');
    const roles = await this.discord.roles();
    actor = await this.trusted(actor.userId);
    const result = this.request('purchase', actor, input, () => {
      if (!this.store.settings(this.guildId, 'shop').value.enabled)
        fail('DISABLED');
      const row = this.db
        .prepare(
          'SELECT * FROM xp_products WHERE guild_id = ? AND id = ? AND removed_at IS NULL',
        )
        .get(this.guildId, productId);
      if (!row?.enabled) fail('PRODUCT_UNAVAILABLE');
      if (row.version !== input.version) fail('PRODUCT_CONFLICT');
      this.assertSafeRole(row.role_id, roles);
      if (actor.roleIds.includes(row.role_id)) fail('ROLE_OWNED');
      if (
        this.db
          .prepare(
            "SELECT 1 FROM xp_orders WHERE guild_id = ? AND user_id = ? AND role_id = ? AND state IN ('pending','processing','review')",
          )
          .get(this.guildId, actor.userId, row.role_id)
      )
        fail('ORDER_PENDING');
      const member = this.assertGeneration(actor);
      const now = this.clock();
      const orderId = Number(
        this.db
          .prepare(
            `INSERT INTO xp_orders
        (guild_id, user_id, product_id, product_version, snapshot_json, role_id, amount_milli, generation, reset_version, state, available_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(
            this.guildId,
            actor.userId,
            row.id,
            row.version,
            JSON.stringify(productShape(row)),
            row.role_id,
            row.price_xp * 1000,
            member.generation,
            member.reset_version,
            now,
            now,
            now,
          ).lastInsertRowid,
      );
      this.change(
        actor.userId,
        -row.price_xp * 1000,
        'purchase',
        `order:${orderId}:purchase`,
        member,
      );
      this.db
        .prepare('UPDATE xp_products SET role_locked = 1 WHERE id = ?')
        .run(row.id);
      this.audit(actor.userId, 'purchase', {
        orderId,
        productId: row.id,
        amountXp: row.price_xp,
      });
      return {
        order: orderShape(this.order(orderId)),
        profile: this.store.profile(this.guildId, actor.userId),
      };
    });
    await this.processOrder(result.order.id);
    return {
      order: orderShape(this.order(result.order.id)),
      profile: this.store.profile(this.guildId, actor.userId),
    };
  }

  order(id) {
    return this.db
      .prepare('SELECT * FROM xp_orders WHERE guild_id = ? AND id = ?')
      .get(this.guildId, id);
  }

  async adjust(actor, input) {
    this.allowed(actor, 'xp.adjust');
    validateAdjustment(input);
    const target = await this.trusted(input.userId);
    actor = await this.trusted(actor.userId);
    return this.request('xp.adjust', actor, input, () => {
      this.allowed(actor, 'xp.adjust');
      const member = this.assertGeneration(target);
      this.adjustMember(
        actor,
        member,
        input,
        `adjust:${actor.userId}:${input.key}`,
      );
      return {
        userId: target.userId,
        amountXp: input.amount,
        operation: input.operation,
        reason: input.reason,
        profile: this.store.profile(this.guildId, target.userId),
      };
    });
  }

  adjustMember(actor, member, input, key, roleId = null) {
    let deltaMilli =
      input.operation === 'set'
        ? input.amount * 1000 - member.xp_milli
        : input.amount * 1000 * (input.operation === 'add' ? 1 : -1);
    if (roleId && input.operation === 'remove')
      deltaMilli = Math.max(deltaMilli, -member.xp_milli);
    const ledger = this.change(
      member.user_id,
      deltaMilli,
      'adjust',
      key,
      member,
    );
    this.audit(actor.userId, 'xp.adjust', {
      userId: member.user_id,
      amount: input.amount,
      operation: input.operation,
      reason: input.reason,
      ledgerId: ledger.id,
      ...(roleId
        ? { roleId, batchKey: input.key, deltaXp: deltaMilli / 1000 }
        : {}),
    });
  }

  async roleAdjustmentTargets(actor, input) {
    this.allowed(actor, 'xp.adjust');
    validateAdjustment(input);
    if (!userIdValid(input.roleId)) fail('INVALID_ADJUST_ROLE');
    const roles = await this.discord.roles();
    const role = roles.find(({ id }) => id === input.roleId);
    if (!role) fail('INVALID_ADJUST_ROLE');
    const members = await this.discord.members(input.roleId);
    actor = await this.trusted(actor.userId);
    this.allowed(actor, 'xp.adjust');
    const targets = [
      ...new Map(
        members
          .filter(
            (member) => !member.bot && member.roleIds.includes(input.roleId),
          )
          .map((member) => [member.userId, this.assertGeneration(member)]),
      ).values(),
    ].sort((a, b) => a.user_id.localeCompare(b.user_id));
    if (!targets.length) fail('EMPTY_ADJUST_ROLE');
    const targetHash = createHash('sha256')
      .update(
        canonical(
          targets.map((member) => ({
            userId: member.user_id,
            generation: member.generation,
            resetVersion: member.reset_version,
            joinedAt: member.joined_at,
          })),
        ),
      )
      .digest('hex');
    return { actor, targets, roleName: role.name, targetHash };
  }

  async adjustRolePreview(actor, input) {
    const { targets, roleName, targetHash } = await this.roleAdjustmentTargets(
      actor,
      input,
    );
    return {
      roleId: input.roleId,
      roleName,
      memberCount: targets.length,
      amountXp: input.amount,
      operation: input.operation,
      reason: input.reason,
      targetHash,
    };
  }

  async adjustRole(actor, input) {
    this.allowed(actor, 'xp.adjust');
    validateAdjustment(input);
    if (!userIdValid(input.roleId)) fail('INVALID_ADJUST_ROLE');
    if (
      typeof input.targetHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.targetHash)
    )
      fail('INVALID_TRANSACTION');
    const previous = this.requestRecord('xp.adjustRole', actor, input).previous;
    if (previous !== undefined) return previous;
    const selected = await this.roleAdjustmentTargets(actor, input);
    return this.request('xp.adjustRole', selected.actor, input, () => {
      if (selected.targetHash !== input.targetHash) fail('ROLE_ADJUST_CHANGED');
      let zeroedCount = 0;
      for (const target of selected.targets) {
        const member = this.store.member(this.guildId, target.user_id);
        if (
          !member?.active ||
          member.generation !== target.generation ||
          member.reset_version !== target.reset_version ||
          member.joined_at !== target.joined_at
        )
          fail('ROLE_ADJUST_CHANGED');
        if (
          input.operation === 'remove' &&
          member.xp_milli <= input.amount * 1000
        )
          zeroedCount += 1;
        this.adjustMember(
          selected.actor,
          member,
          input,
          `adjustRole:${actor.userId}:${input.key}`,
          input.roleId,
        );
      }
      const result = {
        roleId: input.roleId,
        roleName: selected.roleName,
        memberCount: selected.targets.length,
        amountXp: input.amount,
        operation: input.operation,
        reason: input.reason,
        zeroedCount,
      };
      this.audit(actor.userId, 'xp.adjustRole', {
        ...result,
        batchKey: input.key,
      });
      return result;
    });
  }

  async gift(actor, input) {
    const requestedAmount = this.parseAmount(
      input.amount,
      'INVALID_TRANSACTION',
    );
    if (actor.userId === input.userId) fail('INVALID_TRANSACTION');
    const target = await this.trusted(input.userId);
    actor = await this.trusted(actor.userId);
    return this.request('gift.send', actor, input, () => {
      const settings = this.store.settings(this.guildId, 'gift');
      if (!settings.value.enabled) fail('DISABLED');
      const sender = this.assertGeneration(actor);
      const recipient = this.assertGeneration(target);
      const amount = this.resolveAmount(sender, requestedAmount);
      const basisPoints = Math.round(settings.value.feePercent * 100);
      const feePercent = basisPoints / 100;
      const feeXp = roundedXpFeeMilli(amount * 1000, feePercent) / 1000;
      const receivedXp = amount - feeXp;
      this.change(
        actor.userId,
        -amount * 1000,
        'gift_send',
        `gift:${actor.userId}:${input.key}:send`,
        sender,
      );
      this.change(
        target.userId,
        receivedXp * 1000,
        'gift_receive',
        `gift:${actor.userId}:${input.key}:receive`,
        recipient,
      );
      this.audit(actor.userId, 'gift', {
        userId: target.userId,
        amountXp: amount,
        feeXp,
        feePercent,
        receivedXp,
        settingsVersion: settings.version,
      });
      this.db
        .prepare(
          `INSERT INTO xp_gift_totals (guild_id,sender_id,recipient_id,amount_xp)
           VALUES (?,?,?,?)
           ON CONFLICT(guild_id,sender_id,recipient_id) DO UPDATE SET
             amount_xp=xp_gift_totals.amount_xp+excluded.amount_xp`,
        )
        .run(this.guildId, actor.userId, target.userId, amount);
      return {
        userId: target.userId,
        amountXp: amount,
        feeXp,
        feePercent,
        receivedXp,
        profile: this.store.profile(this.guildId, actor.userId),
      };
    });
  }

  prepareGame(actor, input, lease = null) {
    if (!XP_GAMES.includes(input.game)) fail('INVALID_BET');
    const requestedAmount = this.parseAmount(input.amount, 'INVALID_BET');
    return this.store.transaction(() => {
      this.assertAvailable();
      this.store.assertXpActive(this.guildId, actor.userId);
      this.assertGeneration(actor);
      this.casino.assertAllowed(actor);
      const { previous: receipt } = this.requestRecord(
        'game.play',
        actor,
        input,
      );
      if (receipt !== undefined) return { receipt };
      if (XP_PVP_GAMES.includes(input.game)) fail('PVP_DISCORD_ONLY');
      if (input.game === 'rps') fail('RPS_DISCORD_ONLY');
      this.assertGameIdle(actor.userId, lease);
      const settings = this.store.settings(this.guildId, 'games');
      const config = settings.value[input.game];
      this.gameTestMode(config, actor.userId);
      if (
        config.allowedRoleIds.length &&
        !config.allowedRoleIds.some((id) => actor.roleIds.includes(id))
      )
        fail('GAME_RESTRICTED');
      if (
        config.allowedChannelIds.length &&
        !config.allowedChannelIds.includes(input.channelId)
      )
        fail('GAME_RESTRICTED');
      const member = this.assertGeneration(actor);
      const amount = this.resolveAmount(
        member,
        requestedAmount,
        config.maxBetXp,
      );
      const previous = this.db
        .prepare(
          'SELECT id, created_at, snapshot_json FROM xp_game_rounds WHERE guild_id = ? AND user_id = ? AND game = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(this.guildId, actor.userId, input.game);
      let previousWheelFirst;
      if (input.game === 'wheel' && previous) {
        const snapshot = JSON.parse(previous.snapshot_json);
        previousWheelFirst =
          snapshot.wheelFrames === undefined
            ? snapshot.outcomes[previous.id % snapshot.outcomes.length].id
            : validateWheelAnimationFrames(
                snapshot.wheelFrames,
                snapshot.outcomes,
              )[0];
      }
      const result = drawGame(
        input.game,
        config,
        amount,
        input.choice,
        this.rng,
        this.visualRng,
        previousWheelFirst,
      );
      const previewId = randomInt(1, 2 ** 48 - 1);
      if (input.game === 'wheel') result.wheelVisualSeed = previewId;
      if (lease)
        this.store.reserveGameXp(
          this.guildId,
          actor.userId,
          member,
          amount * 1000,
          result.payoutMilli,
          lease,
        );
      return {
        member,
        amount,
        config,
        settingsVersion: settings.version,
        result,
        preview: {
          id: previewId,
          game: input.game,
          amountXp: amount,
          ...structuredClone(result),
          display: { items: gameItems(input.game, config) },
          payoutXp: result.payoutMilli / 1000,
          netXp: result.payoutMilli / 1000 - amount,
          rtp: gameRtp(input.game, config, input.choice),
          settingsVersion: settings.version,
          profile: this.store.profile(this.guildId, actor.userId),
        },
      };
    });
  }

  game(
    actor,
    input,
    lease = null,
    prepared = this.prepareGame(actor, input, lease),
  ) {
    if (prepared.receipt !== undefined) return prepared.receipt;
    return this.request('game.play', actor, input, () => {
      this.casino.assertAllowed(actor);
      this.assertGameIdle(actor.userId, lease);
      const member = this.assertGeneration(actor, prepared.member);
      const { amount, config, result, settingsVersion } = prepared;
      const id = Number(
        this.db
          .prepare(
            'INSERT INTO xp_game_rounds (guild_id, user_id, game, amount_xp, payout_milli, outcome, choice, settings_version, snapshot_json, generation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            this.guildId,
            actor.userId,
            input.game,
            amount,
            result.payoutMilli,
            result.outcome,
            input.choice ?? null,
            settingsVersion,
            JSON.stringify({
              ...config,
              ...(result.reels ? { reels: result.reels } : {}),
              ...(result.matchCount !== undefined
                ? { matchCount: result.matchCount }
                : {}),
              ...(result.wheelFrames
                ? { wheelFrames: result.wheelFrames }
                : {}),
              ...(result.wheelVisualSeed !== undefined
                ? { wheelVisualSeed: result.wheelVisualSeed }
                : {}),
            }),
            member.generation,
            this.clock(),
          ).lastInsertRowid,
      );
      this.change(
        actor.userId,
        -amount * 1000,
        'game_bet',
        `game:${id}:bet`,
        member,
        lease,
      );
      this.change(
        actor.userId,
        result.payoutMilli,
        'game_payout',
        `game:${id}:payout`,
        member,
        lease,
      );
      return {
        id,
        game: input.game,
        amountXp: amount,
        choice: input.choice ?? null,
        ...result,
        ...(['slots', 'wheel'].includes(input.game)
          ? { display: { items: gameItems(input.game, config) } }
          : {}),
        payoutXp: result.payoutMilli / 1000,
        netXp: result.payoutMilli / 1000 - amount,
        rtp: gameRtp(input.game, config, input.choice),
        settingsVersion,
        profile: this.store.profile(this.guildId, actor.userId),
      };
    });
  }

  nicknameSync(actor, input) {
    this.allowed(actor, 'nickname.manage');
    if (
      input.after !== undefined &&
      (typeof input.after !== 'string' ||
        (input.after !== '' && !userIdValid(input.after)))
    )
      fail('INVALID_CURSOR');
    return this.store.transaction(() => {
      const rows = this.db
        .prepare(
          'SELECT user_id FROM xp_members WHERE guild_id = ? AND active = 1 AND user_id > ? ORDER BY user_id LIMIT 50',
        )
        .all(this.guildId, input.after ?? '');
      for (const row of rows)
        this.store.enqueueNickname(this.guildId, row.user_id, this.clock());
      const nextCursor = rows.length === 50 ? rows.at(-1).user_id : null;
      this.db
        .prepare(
          `INSERT INTO xp_nickname_sweeps (guild_id, after_user_id, active)
        VALUES (?, ?, ?) ON CONFLICT (guild_id) DO UPDATE SET
        after_user_id = excluded.after_user_id, active = excluded.active`,
        )
        .run(
          this.guildId,
          nextCursor ?? rows.at(-1)?.user_id ?? input.after ?? '',
          Number(Boolean(nextCursor)),
        );
      return {
        queued: rows.filter((row) => row.user_id !== XP_OWNER_ID).length,
        nextCursor,
        scheduled: Boolean(nextCursor),
      };
    });
  }

  nicknameStatus(actor, input, kind = 'nickname') {
    this.allowed(
      actor,
      kind === 'nickname' ? 'nickname.manage' : 'levelroles.manage',
    );
    const before = cursor(input.before) ?? Number.MAX_SAFE_INTEGER;
    const items = this.db
      .prepare(
        `SELECT id, user_id AS userId, generation, reset_version AS resetVersion,
      state, attempts, error_code AS errorCode, created_at AS createdAt FROM xp_jobs
      WHERE guild_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 50`,
      )
      .all(this.guildId, kind, before);
    const sweep = this.db
      .prepare(
        `SELECT active, after_user_id AS after FROM ${kind === 'nickname' ? 'xp_nickname_sweeps' : 'xp_level_role_sweeps'} WHERE guild_id = ?`,
      )
      .get(this.guildId);
    const counts = this.db
      .prepare(
        'SELECT state, COUNT(*) AS count FROM xp_jobs WHERE guild_id = ? AND kind = ? GROUP BY state',
      )
      .all(this.guildId, kind);
    return {
      items,
      sweep: { active: Boolean(sweep?.active), after: sweep?.after ?? null },
      counts: Object.fromEntries(counts.map((row) => [row.state, row.count])),
      nextCursor: items.length === 50 ? items.at(-1).id : null,
    };
  }

  summary(actor) {
    this.allowed(actor, 'admin.view');
    const members = this.db
      .prepare(
        `
        WITH balances AS (
          SELECT xp_milli, ROW_NUMBER() OVER (ORDER BY xp_milli) AS position,
            COUNT(*) OVER () AS member_count
          FROM xp_members WHERE guild_id = ? AND active = 1
        )
        SELECT COUNT(*) AS members, COALESCE(SUM(xp_milli),0) AS balanceMilli,
          ROUND(COALESCE(AVG(xp_milli),0) / 1000) AS averageBalanceXp,
          ROUND(COALESCE(AVG(CASE
            WHEN position IN ((member_count + 1) / 2, (member_count + 2) / 2)
            THEN xp_milli END),0) / 1000) AS medianBalanceXp
        FROM balances
        `,
      )
      .get(this.guildId);
    const orders = this.db
      .prepare(
        'SELECT state, COUNT(*) AS count, SUM(amount_milli - refund_milli) AS spentMilli FROM xp_orders WHERE guild_id = ? GROUP BY state',
      )
      .all(this.guildId);
    const jobs = this.db
      .prepare(
        "SELECT state, COUNT(*) AS count FROM xp_jobs WHERE guild_id = ? AND kind = 'nickname' GROUP BY state",
      )
      .all(this.guildId);
    return {
      ...members,
      shopSpentXp: orders.reduce((sum, row) => sum + row.spentMilli, 0) / 1000,
      gameRecords: this.store.gameRecords(this.guildId),
      activityRecords: this.store.stats(this.guildId, null, null, this.clock()),
      orders: Object.fromEntries(orders.map((row) => [row.state, row.count])),
      nickname: Object.fromEntries(jobs.map((row) => [row.state, row.count])),
    };
  }

  completeOrder(order) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO xp_entitlements (guild_id, user_id, role_id, product_id, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.guildId,
        order.user_id,
        order.role_id,
        order.product_id,
        order.id,
        this.clock(),
      );
    this.db
      .prepare(
        "UPDATE xp_orders SET state = 'completed', claim_token = NULL, claimed_until = NULL, error_code = NULL, updated_at = ? WHERE id = ?",
      )
      .run(this.clock(), order.id);
    this.logs.enqueue('purchase', `order:${order.id}:completed`, 'purchase', {
      userId: order.user_id,
      orderId: order.id,
      roleId: order.role_id,
      title: JSON.parse(order.snapshot_json).title,
      amountXp: order.amount_milli / 1000,
    });
  }

  refundOrder(order, actorId, code) {
    const ledger = this.store.refundXp(
      this.guildId,
      order.user_id,
      order.amount_milli,
      `order:${order.id}:refund`,
      order.reset_version,
      this.clock(),
    );
    const state =
      ledger.kind === 'refund_forfeited' ? 'refund_forfeited' : 'refunded';
    this.db
      .prepare(
        'UPDATE xp_orders SET state = ?, refund_milli = ?, error_code = ?, claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?',
      )
      .run(state, ledger.delta_milli, code, this.clock(), order.id);
    this.audit(actorId, 'order.refund', {
      orderId: order.id,
      state,
      amountXp: ledger.delta_milli / 1000,
      reason: code,
    });
    this.logs.enqueue('purchase', `order:${order.id}:refund`, 'refund', {
      actorId,
      userId: order.user_id,
      orderId: order.id,
      roleId: order.role_id,
      title: JSON.parse(order.snapshot_json).title,
      amountXp: order.amount_milli / 1000,
      refundXp: ledger.delta_milli / 1000,
      reason: code,
      forfeited: state === 'refund_forfeited',
    });
  }

  async reviewOrder(actor, input) {
    this.allowed(actor, 'orders.manage');
    const id = cursor(input.id);
    if (!id || !['retry', 'complete', 'refund'].includes(input.action))
      fail('INVALID_ORDER');
    const order = this.order(id);
    if (!order) fail('INVALID_ORDER');
    const member = await this.discord.member(order.user_id);
    const roles = input.action === 'retry' ? await this.discord.roles() : null;
    actor = await this.trusted(actor.userId);
    const result = this.request('order.review', actor, input, () => {
      this.allowed(actor, 'orders.manage');
      const fresh = this.order(id);
      if (!['review', 'pending'].includes(fresh.state)) fail('ORDER_CONFLICT');
      const hasRole = member?.roleIds.includes(fresh.role_id);
      if (input.action === 'complete') {
        if (!hasRole) fail('ROLE_NOT_GRANTED');
        this.assertGeneration(member, fresh);
        this.completeOrder(fresh);
      } else if (input.action === 'refund') {
        if (hasRole) fail('ROLE_ALREADY_GRANTED');
        this.refundOrder(fresh, actor.userId, 'MANUAL_REFUND');
      } else {
        if (!member || member.bot) fail('STALE_MEMBER');
        this.assertGeneration(member, fresh);
        this.assertSafeRole(fresh.role_id, roles);
        if (hasRole) this.completeOrder(fresh);
        else
          this.db
            .prepare(
              "UPDATE xp_orders SET state = 'pending', attempts = 0, available_at = ?, claim_token = NULL, claimed_until = NULL, error_code = NULL, updated_at = ? WHERE id = ?",
            )
            .run(this.clock(), this.clock(), fresh.id);
      }
      this.audit(actor.userId, 'order.review', {
        orderId: id,
        action: input.action,
      });
      return { order: orderShape(this.order(id)) };
    });
    if (input.action === 'retry') await this.processOrder(id);
    return { ...result, order: orderShape(this.order(id)) };
  }

  processOrder(id) {
    if (this.activeOrders.has(id)) return this.activeOrders.get(id);
    if (this.activeOrders.size || this.nicknameRunning)
      return Promise.resolve();
    const promise = this.runOrder(id).finally(() =>
      this.activeOrders.delete(id),
    );
    this.activeOrders.set(id, promise);
    return promise;
  }

  async runOrder(id) {
    this.assertAvailable();
    const order = this.store.transaction(() => {
      const row = this.order(id);
      if (
        !row ||
        !['pending', 'processing'].includes(row.state) ||
        row.available_at > this.clock() ||
        (row.state === 'processing' && row.claimed_until > this.clock())
      )
        return null;
      const stored = this.store.member(this.guildId, row.user_id);
      if (
        !stored?.active ||
        stored.generation !== row.generation ||
        stored.reset_version !== row.reset_version
      ) {
        this.db
          .prepare(
            "UPDATE xp_orders SET state = 'review', error_code = 'STALE_MEMBER', claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?",
          )
          .run(this.clock(), id);
        return null;
      }
      if (row.attempts >= 3) {
        this.db
          .prepare(
            "UPDATE xp_orders SET state = 'review', error_code = 'ATTEMPTS_EXHAUSTED', claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?",
          )
          .run(this.clock(), id);
        return null;
      }
      return this.db
        .prepare(
          "UPDATE xp_orders SET state = 'processing', attempts = attempts + 1, claim_token = ?, claimed_until = ?, updated_at = ? WHERE id = ? RETURNING *",
        )
        .get(randomUUID(), this.clock() + 30000, this.clock(), id);
    });
    if (!order) return;
    let status = 'review';
    let code = 'DISCORD_UNAVAILABLE';
    let retryAfterMs = 0;
    try {
      let member = await this.trusted(order.user_id);
      this.assertGeneration(member, order);
      if (member.roleIds.includes(order.role_id)) {
        status = 'completed';
      } else {
        const roles = await this.discord.roles();
        this.assertAvailable();
        try {
          this.assertSafeRole(order.role_id, roles);
        } catch (error) {
          if (error instanceof XpError && error.code === 'UNSAFE_ROLE') {
            status = 'refund';
            code = 'UNSAFE_ROLE';
          } else throw error;
        }
        if (status !== 'refund') {
          member = await this.trusted(order.user_id);
          this.assertGeneration(member, order);
          let deliveryError = null;
          try {
            const role = this.assertSafeRole(order.role_id, roles);
            await this.discord.addRole(order.user_id, order.role_id, {
              joinedAt: member.joinedAt,
              role,
            });
          } catch (error) {
            deliveryError = error;
            recordXpDiagnostic(
              this.store,
              this.guildId,
              {
                source: 'order',
                code: 'ORDER_DELIVERY_UNCERTAIN',
                level: 'warning',
                orderId: order.id,
                userId: order.user_id,
                roleId: order.role_id,
                attempt: order.attempts,
              },
              error,
            );
            if (Number.isFinite(error.retryAfter))
              retryAfterMs = Math.min(
                86400000,
                Math.max(0, Math.ceil(error.retryAfter)),
              );
          }
          this.assertAvailable();
          const verified = await this.trusted(order.user_id);
          this.assertGeneration(verified, order);
          if (verified.roleIds.includes(order.role_id)) status = 'completed';
          else {
            code = 'ROLE_NOT_GRANTED';
            status = order.attempts >= 3 ? 'review' : 'pending';
            if (
              deliveryError?.code === 50013 ||
              deliveryError?.code === 10011
            ) {
              status = 'refund';
              code = 'ROLE_UNAVAILABLE';
            } else if (deliveryError?.code === 'UNSAFE_ROLE') {
              status = 'refund';
              code = 'UNSAFE_ROLE';
            }
          }
        }
      }
      if (status === 'refund') {
        const verified = await this.trusted(order.user_id);
        this.assertGeneration(verified, order);
        if (verified.roleIds.includes(order.role_id)) status = 'completed';
      }
    } catch (error) {
      code = error instanceof XpError ? error.code : 'DISCORD_UNAVAILABLE';
      status = 'review';
      recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'order',
          code: 'ORDER_PROCESSING_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          orderId: order.id,
          userId: order.user_id,
          attempt: order.attempts,
        },
        error,
      );
    }
    if (this.closed) return;
    this.store.transaction(() => {
      const fresh = this.order(id);
      if (
        fresh.state !== 'processing' ||
        fresh.claim_token !== order.claim_token
      )
        return;
      const member = this.store.member(this.guildId, order.user_id);
      if (
        !member?.active ||
        member.generation !== order.generation ||
        member.reset_version !== order.reset_version
      ) {
        status = 'review';
        code = 'STALE_MEMBER';
      }
      if (status === 'completed') this.completeOrder(fresh);
      else if (status === 'refund')
        this.refundOrder(fresh, order.user_id, code);
      else
        this.db
          .prepare(
            'UPDATE xp_orders SET state = ?, error_code = ?, available_at = ?, claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?',
          )
          .run(
            status,
            code,
            this.clock() + Math.max(1000 * 2 ** order.attempts, retryAfterMs),
            this.clock(),
            id,
          );
    });
  }

  memberUpdated(previous, member) {
    if (this.closed || member.bot) return;
    this.casino.observe(member);
    const stored = this.store.member(this.guildId, member.userId);
    if (!stored?.active) return;
    this.store.transaction(() => {
      const saved = this.db
        .prepare(
          'SELECT * FROM xp_nicknames WHERE guild_id = ? AND user_id = ?',
        )
        .get(this.guildId, member.userId);
      const settings = this.store.settings(this.guildId, 'nickname').value;
      const base = settings.enabled
        ? nicknameBase(
            member.nickname ?? member.displayName,
            settings.template,
            saved?.applied_prefix,
          )
        : (member.nickname ?? member.displayName);
      if (
        previous.nickname !== member.nickname &&
        saved &&
        !isAppliedName(saved, member.nickname) &&
        !isDesiredName(saved, member.nickname)
      ) {
        this.db
          .prepare(
            'UPDATE xp_nicknames SET original_nickname = ?, base_name = ?, applied_name = NULL, applied_prefix = NULL, desired_name = NULL, updated_at = ? WHERE guild_id = ? AND user_id = ?',
          )
          .run(
            member.nickname === null ? null : base || null,
            base,
            this.clock(),
            this.guildId,
            member.userId,
          );
      }
      const rolesChanged =
        canonical([...previous.roleIds].sort()) !==
        canonical([...member.roleIds].sort());
      if (
        rolesChanged ||
        (previous.nickname !== member.nickname &&
          !isAppliedName(saved, member.nickname) &&
          !isDesiredName(saved, member.nickname))
      )
        this.store.enqueueNickname(this.guildId, member.userId, this.clock());
    });
  }

  async runNickname(job) {
    if (job.user_id === XP_OWNER_ID) {
      this.store.cancelOwnerNicknameJobs(this.guildId);
      return;
    }
    let error = null;
    let retryAfterMs = 0;
    try {
      const member = await this.trusted(job.user_id);
      if (this.activeGames.has(job.user_id)) {
        this.db
          .prepare(
            `
          UPDATE xp_jobs SET state = 'pending', attempts = attempts - 1,
            claim_token = NULL, claimed_until = NULL, available_at = ?
          WHERE id = ? AND state = 'processing' AND claim_token = ?
        `,
          )
          .run(this.clock(), job.id, job.claim_token);
        return;
      }
      const stored = this.assertGeneration(member, job);
      const settings = this.store.settings(this.guildId, 'nickname');
      const enabled =
        settings.value.enabled &&
        !settings.value.excludedRoleIds.some((id) =>
          member.roleIds.includes(id),
        );
      let saved = this.db
        .prepare(
          'SELECT * FROM xp_nicknames WHERE guild_id = ? AND user_id = ?',
        )
        .get(this.guildId, job.user_id);
      const actualName = member.nickname ?? member.displayName;
      const baseName = enabled
        ? nicknameBase(
            actualName,
            settings.value.template,
            saved?.applied_prefix,
          )
        : actualName;
      const originalNickname =
        member.nickname === null
          ? null
          : enabled
            ? baseName || null
            : member.nickname;
      if (!saved) {
        this.db
          .prepare(
            'INSERT INTO xp_nicknames (guild_id, user_id, original_nickname, base_name, generation, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            this.guildId,
            job.user_id,
            originalNickname,
            baseName,
            stored.generation,
            this.clock(),
          );
        saved = this.db
          .prepare(
            'SELECT * FROM xp_nicknames WHERE guild_id = ? AND user_id = ?',
          )
          .get(this.guildId, job.user_id);
      } else if (
        !isAppliedName(saved, member.nickname) &&
        !isDesiredName(saved, member.nickname) &&
        (member.nickname !== saved.original_nickname ||
          (member.nickname === null && actualName !== saved.base_name) ||
          saved.generation !== stored.generation)
      ) {
        this.db
          .prepare(
            'UPDATE xp_nicknames SET original_nickname = ?, base_name = ?, applied_name = NULL, applied_prefix = NULL, desired_name = NULL, generation = ?, updated_at = ? WHERE guild_id = ? AND user_id = ?',
          )
          .run(
            originalNickname,
            baseName,
            stored.generation,
            this.clock(),
            this.guildId,
            job.user_id,
          );
        saved = this.db
          .prepare(
            'SELECT * FROM xp_nicknames WHERE guild_id = ? AND user_id = ?',
          )
          .get(this.guildId, job.user_id);
      }
      if (enabled) {
        const base = nicknameBase(
          saved.base_name,
          settings.value.template,
          saved.applied_prefix,
        );
        const original =
          saved.original_nickname === null
            ? null
            : nicknameBase(
                saved.original_nickname,
                settings.value.template,
                saved.applied_prefix,
              ) || null;
        if (base !== saved.base_name || original !== saved.original_nickname) {
          this.db
            .prepare(
              'UPDATE xp_nicknames SET base_name = ?, original_nickname = ? WHERE guild_id = ? AND user_id = ?',
            )
            .run(base, original, this.guildId, job.user_id);
          saved = { ...saved, base_name: base, original_nickname: original };
        }
      }
      const prefix = settings.value.template.replace(
        '{레벨}',
        String(this.store.progress(this.guildId, stored.xp_milli).level),
      );
      const target = enabled
        ? Array.from([prefix, saved.base_name].filter(Boolean).join(' '))
            .slice(0, 32)
            .join('')
        : isAppliedName(saved, member.nickname) ||
            isDesiredName(saved, member.nickname)
          ? saved.original_nickname
          : member.nickname;
      if (target !== member.nickname) {
        if (!member.manageable) fail('NICKNAME_UNMANAGEABLE');
        this.assertGeneration(member, job);
        // Persist the intended name before sending so Gateway echoes are recognizable.
        this.db
          .prepare(
            "UPDATE xp_nicknames SET desired_name = ?, generation = ?, state = 'processing', updated_at = ? WHERE guild_id = ? AND user_id = ?",
          )
          .run(
            target,
            stored.generation,
            this.clock(),
            this.guildId,
            job.user_id,
          );
        await this.discord.setNickname(job.user_id, target, {
          joinedAt: member.joinedAt,
        });
        this.assertAvailable();
        const verified = await this.trusted(job.user_id);
        this.assertGeneration(verified, job);
        if (verified.nickname !== target) fail('NICKNAME_NOT_CHANGED');
      }
      this.db
        .prepare(
          "UPDATE xp_nicknames SET applied_name = ?, applied_prefix = ?, desired_name = NULL, state = 'completed', error_code = NULL, updated_at = ? WHERE guild_id = ? AND user_id = ?",
        )
        .run(
          enabled ? target : null,
          enabled ? prefix : null,
          this.clock(),
          this.guildId,
          job.user_id,
        );
    } catch (caught) {
      error = caught instanceof XpError ? caught.code : 'DISCORD_UNAVAILABLE';
      recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'nickname',
          code: 'NICKNAME_SYNC_FAILED',
          level: caught instanceof XpError ? 'warning' : 'error',
          jobId: job.id,
          userId: job.user_id,
          attempt: job.attempts,
        },
        caught,
      );
      if (Number.isFinite(caught.retryAfter))
        retryAfterMs = Math.min(
          86400000,
          Math.max(0, Math.ceil(caught.retryAfter)),
        );
      if (!this.closed)
        this.db
          .prepare(
            "UPDATE xp_nicknames SET state = 'failed', error_code = ?, updated_at = ? WHERE guild_id = ? AND user_id = ?",
          )
          .run(error, this.clock(), this.guildId, job.user_id);
    }
    if (!this.closed) {
      try {
        this.store.finishJob(
          job.id,
          job.claim_token,
          this.clock(),
          error,
          retryAfterMs,
        );
      } catch (caught) {
        if (!(caught instanceof XpError && caught.code === 'JOB_CONFLICT'))
          throw caught;
      }
    }
  }

  tick() {
    if (this.running) return this.running;
    if (this.closed || this.botControl.changing || !this.isAvailable())
      return Promise.resolve();
    this.running = this.runTick().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async runTick() {
    if (!this.closed && this.isAvailable())
      void this.personalRoles
        .tick()
        .catch((error) =>
          this.personalRoles.diagnostic(
            'PERSONAL_ROLE_NOTICE_WORKER_FAILED',
            error,
          ),
        );
    if (!this.closed && this.isAvailable())
      void this.sanctions.tick().catch((error) =>
        recordXpDiagnostic(
          this.store,
          this.guildId,
          {
            source: 'sanctions',
            code: 'SANCTION_WORKER_FAILED',
            level: 'error',
          },
          error,
        ),
      );
    await this.quiz.tick();
    await this.casino.tick();
    if (!this.closed && this.isAvailable()) void this.forum.tick();
    await this.pvp.tick();
    await this.rps.tick();
    if (!this.closed && this.isAvailable()) sweepLevelRoles(this);
    if (this.activeOrders.size) {
      await Promise.all(this.activeOrders.values());
      await this.raffles.tick();
      await this.logs.tick();
      return;
    }
    const sweep = this.nicknamePaused
      ? null
      : this.db
          .prepare(
            'SELECT * FROM xp_nickname_sweeps WHERE guild_id = ? AND active = 1',
          )
          .get(this.guildId);
    if (sweep)
      this.store.transaction(() => {
        const rows = this.db
          .prepare(
            'SELECT user_id FROM xp_members WHERE guild_id = ? AND active = 1 AND user_id > ? ORDER BY user_id LIMIT 50',
          )
          .all(this.guildId, sweep.after_user_id);
        for (const row of rows)
          this.store.enqueueNickname(this.guildId, row.user_id, this.clock());
        this.db
          .prepare(
            'UPDATE xp_nickname_sweeps SET after_user_id = ?, active = ? WHERE guild_id = ?',
          )
          .run(
            rows.at(-1)?.user_id ?? sweep.after_user_id,
            Number(rows.length === 50),
            this.guildId,
          );
      });
    const order = this.db
      .prepare(
        "SELECT id FROM xp_orders WHERE guild_id = ? AND ((state = 'pending' AND available_at <= ?) OR (state = 'processing' AND claimed_until <= ?)) ORDER BY id LIMIT 1",
      )
      .get(this.guildId, this.clock(), this.clock());
    if (order) await this.processOrder(order.id);
    if (!this.closed && this.isAvailable()) {
      const roleJob = this.store.claimJob(
        this.guildId,
        this.clock(),
        30000,
        [...this.activeGames.keys()],
        'levelrole',
      );
      if (roleJob) await runLevelRoleJob(this, roleJob);
    }
    if (!this.nicknamePaused && !this.closed && this.isAvailable()) {
      const job = this.store.claimJob(this.guildId, this.clock(), 30000, [
        ...this.activeGames.keys(),
      ]);
      if (job) {
        this.nicknameRunning = true;
        try {
          await this.runNickname(job);
        } finally {
          this.nicknameRunning = false;
        }
      }
      await this.raffles.tick();
    }
    await this.logs.tick();
  }

  async idle() {
    await Promise.allSettled(
      [
        this.running,
        ...this.activeOrders.values(),
        ...this.raffles.publishing.values(),
        ...this.pvp.publishing.values(),
        this.logs.running,
        this.forum.running,
        this.sanctions.running,
        this.personalRoles.noticeRunning,
        ...this.casino.processing.values(),
      ].filter(Boolean),
    );
  }

  async close() {
    this.closed = true;
    this.rps.close();
    for (const [userId, lease] of this.activeGames) {
      clearTimeout(lease.timer);
      lease.controller.abort();
      this.store.releaseGameXp(this.guildId, userId, lease);
    }
    this.activeGames.clear();
    await this.idle();
  }
}
