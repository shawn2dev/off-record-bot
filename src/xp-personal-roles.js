import { XpError } from './xp-errors.js';
import { assertSafeShopRole } from './xp-role-policy.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { assertXpRequestAge } from './xp-history.js';
import { quizRewardRoleIds } from './xp-quiz.js';
import { forumRewardRoleIds } from './xp-forum-rewards.js';
import { pendingLevelRoleIds } from './xp-level-roles.js';
import { XP_KO } from './xp-locale-ko.js';
import { randomBytes } from 'node:crypto';

export const PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID = '1448364184684200097';
export const PERSONAL_ROLE_ACCESS_ID = '1522533166554943628';
export const SHARED_ROLE_UPPER_ID = '1575755637856403456';
export const SHARED_ROLE_LOWER_ID = '1559964813814272020';
export const PERSONAL_ROLE_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const id = (value) => typeof value === 'string' && /^\d{17,20}$/.test(value);
const integer = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const fail = (code) => {
  throw new XpError(code);
};

export function validPersonalRoleWelcome(value) {
  return (
    typeof value === 'string' &&
    value.length <= 2000 &&
    value
      .replaceAll('{유저}', 'x'.repeat(23))
      .replaceAll('{채널}', 'x'.repeat(200))
      .replaceAll('{역할}', 'x'.repeat(24)).length <= 2000
  );
}

export function validPersonalRoleSettings(value) {
  if (
    !value ||
    !integer(value.promotionCostXp, 1, 1000000000) ||
    !Array.isArray(value.channelIds) ||
    value.channelIds.length > 100 ||
    value.channelIds.some((item) => !id(item)) ||
    new Set(value.channelIds).size !== value.channelIds.length ||
    !Array.isArray(value.owners) ||
    value.owners.length > 100
  )
    return false;
  if (Object.hasOwn(value, 'shop')) {
    const shop = value.shop;
    if (
      !shop ||
      Object.keys(shop)
        .filter(
          (key) =>
            ![
              'quotaMaxRecipients',
              'channelMinRecipients',
              'creationCostXp',
              'creationEnabled',
            ].includes(key),
        )
        .sort()
        .join(',') !==
        'channelCostXp,channelEnabled,promotionEnabled,quotaCostXp,quotaEnabled' ||
      ['quotaMaxRecipients', 'channelMinRecipients'].some(
        (key) => Object.hasOwn(shop, key) && !integer(shop[key], 1, 1000),
      ) ||
      !integer(shop.quotaCostXp, 1, 1000000000) ||
      !integer(shop.channelCostXp, 1, 1000000000) ||
      (Object.hasOwn(shop, 'creationCostXp') &&
        !integer(shop.creationCostXp, 1, 1000000000)) ||
      (Object.hasOwn(shop, 'creationEnabled') &&
        typeof shop.creationEnabled !== 'boolean') ||
      ['promotionEnabled', 'quotaEnabled', 'channelEnabled'].some(
        (key) => typeof shop[key] !== 'boolean',
      )
    )
      return false;
  }
  const users = new Set();
  const roles = new Set();
  for (const owner of value.owners) {
    if (
      !owner ||
      Object.keys(owner)
        .filter(
          (key) =>
            ![
              'hasDedicatedChannel',
              'dedicatedChannelId',
              'welcomeMessage',
            ].includes(key),
        )
        .sort()
        .join(',') !== 'maxRecipients,personalRoleId,sharedRoleId,userId' ||
      (Object.hasOwn(owner, 'hasDedicatedChannel') &&
        typeof owner.hasDedicatedChannel !== 'boolean') ||
      (Object.hasOwn(owner, 'dedicatedChannelId') &&
        owner.dedicatedChannelId !== null &&
        !id(owner.dedicatedChannelId)) ||
      (Object.hasOwn(owner, 'welcomeMessage') &&
        !validPersonalRoleWelcome(owner.welcomeMessage)) ||
      !id(owner.userId) ||
      !id(owner.personalRoleId) ||
      (owner.sharedRoleId !== null && !id(owner.sharedRoleId)) ||
      !integer(owner.maxRecipients, 0, 1000) ||
      users.has(owner.userId)
    )
      return false;
    users.add(owner.userId);
    for (const roleId of [owner.personalRoleId, owner.sharedRoleId].filter(
      Boolean,
    )) {
      if (
        roles.has(roleId) ||
        [
          PERSONAL_ROLE_ACCESS_ID,
          SHARED_ROLE_UPPER_ID,
          SHARED_ROLE_LOWER_ID,
        ].includes(roleId)
      )
        return false;
      roles.add(roleId);
    }
  }
  return true;
}

export function orderedPersonalRoles(roles) {
  return [...roles].sort(
    (a, b) =>
      b.position - a.position ||
      (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0),
  );
}

export function sharedRoleRange(roles) {
  const ordered = orderedPersonalRoles(roles);
  const upper = ordered.findIndex((role) => role.id === SHARED_ROLE_UPPER_ID);
  const lower = ordered.findIndex((role) => role.id === SHARED_ROLE_LOWER_ID);
  if (upper < 0 || lower <= upper) fail('PERSONAL_ROLE_BOUNDARIES');
  return ordered.slice(upper + 1, lower);
}

export function assertPersonalRole(store, guildId, role) {
  assertSafeShopRole(role, guildId, store, { allowPersonalRole: true });
  if (
    [
      PERSONAL_ROLE_ACCESS_ID,
      SHARED_ROLE_UPPER_ID,
      SHARED_ROLE_LOWER_ID,
    ].includes(role.id)
  )
    fail('PERSONAL_ROLE_CONFLICT');
}

export function validatePersonalRoleRegistration(
  store,
  guildId,
  value,
  roles,
  unplacedRoleId = null,
) {
  const shared = value.owners.some((owner) => owner.sharedRoleId);
  const range = shared ? sharedRoleRange(roles) : [];
  const used = new Set([
    ...quizRewardRoleIds(store, guildId),
    ...forumRewardRoleIds(store, guildId),
    ...pendingLevelRoleIds(store, guildId),
    ...store
      .settings(guildId, 'levelroles')
      .value.rules.map((rule) => rule.roleId),
    ...store.settings(guildId, 'forumrewards').value.adminRoleIds,
    ...store
      .settings(guildId, 'forumrewards')
      .value.forums.flatMap((forum) => forum.tiers.map((tier) => tier.roleId)),
    ...store.database
      .prepare('SELECT role_id FROM xp_products WHERE guild_id=?')
      .all(guildId)
      .map((row) => row.role_id),
  ]);
  for (const owner of value.owners) {
    for (const roleId of [owner.personalRoleId, owner.sharedRoleId].filter(
      Boolean,
    )) {
      if (used.has(roleId)) fail('PERSONAL_ROLE_CONFLICT');
      assertPersonalRole(
        store,
        guildId,
        roles.find((role) => role.id === roleId),
      );
    }
    if (
      owner.sharedRoleId &&
      owner.sharedRoleId !== unplacedRoleId &&
      !range.some((role) => role.id === owner.sharedRoleId)
    )
      fail('PERSONAL_ROLE_BOUNDARIES');
  }
  const pending = store.database
    .prepare(
      "SELECT user_id,role_id FROM xp_personal_role_moves WHERE guild_id=? AND state IN ('pending','review')",
    )
    .all(guildId);
  if (
    pending.some(
      (move) =>
        !value.owners.some(
          (owner) =>
            owner.userId === move.user_id &&
            owner.sharedRoleId === move.role_id,
        ),
    )
  )
    fail('PERSONAL_ROLE_PENDING');
}

export class XpPersonalRoles {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.busy = false;
    this.noticeRunning = null;
    this.nextWelcomeAt = 0;
    this.welcomeGuildId = this.e.guildId;
    this.hasWelcomes = this.pendingWelcomes();
    this.hasNotices = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM xp_personal_role_notices WHERE guild_id=? AND state='pending' LIMIT 1",
        )
        .get(this.e.guildId),
    );
    const recovered = this.db
      .prepare(
        "UPDATE xp_personal_role_moves SET state='review' WHERE guild_id=? AND state='pending'",
      )
      .run(this.e.guildId);
    if (recovered.changes)
      this.diagnostic('PERSONAL_ROLE_RECOVERY_REQUIRED', null);
    const creations = this.db
      .prepare(
        "UPDATE xp_personal_role_creations SET state='review' WHERE guild_id=? AND state='pending'",
      )
      .run(this.e.guildId);
    if (creations.changes)
      this.diagnostic('PERSONAL_ROLE_CREATION_RECOVERY_REQUIRED', null);
  }

  diagnostic(code, error, actorId) {
    recordXpDiagnostic(
      this.e.store,
      this.e.guildId,
      {
        source: 'runtime',
        code,
        level: 'warning',
        actorId,
      },
      error,
    );
  }

  pendingWelcomes() {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM xp_personal_role_welcomes WHERE guild_id=? AND state='pending' LIMIT 1",
        )
        .get(this.e.guildId),
    );
  }

  saveOwner(settings, owner, actorId) {
    const value = {
      ...settings.value,
      owners: settings.value.owners.map((row) =>
        row.userId === owner.userId ? owner : row,
      ),
    };
    const version = settings.version + 1;
    this.db
      .prepare(
        `
      INSERT INTO xp_settings
        (guild_id,section,version,value_json,updated_at,updated_by)
      VALUES (?,'personalroles',?,?,?,?)
      ON CONFLICT(guild_id,section) DO UPDATE SET
        version=excluded.version,value_json=excluded.value_json,
        updated_at=excluded.updated_at,updated_by=excluded.updated_by
    `,
      )
      .run(
        this.e.guildId,
        version,
        JSON.stringify(value),
        this.e.clock(),
        actorId,
      );
    return { version, value };
  }

  setWelcome(context, message) {
    if (!validPersonalRoleWelcome(message))
      fail('PERSONAL_ROLE_WELCOME_INVALID');
    return this.e.store.transaction(() => {
      this.guard(context, context.owner.personalRoleId);
      const settings = this.settings();
      const owner = settings.value.owners.find(
        (row) => row.userId === context.owner.userId,
      );
      if (!owner?.hasDedicatedChannel) fail('PERSONAL_ROLE_WELCOME_DISABLED');
      const updated = { ...owner, welcomeMessage: message.trim() };
      const saved = this.saveOwner(settings, updated, context.actor.userId);
      this.e.audit(owner.userId, 'personalroles.welcome.edit', {
        roleId: owner.personalRoleId,
        enabled: Boolean(updated.welcomeMessage),
        dedicatedChannelId: updated.dedicatedChannelId,
      });
      return { ...context, owner: updated, settings: saved };
    });
  }

  rolesChanged(userId, addedRoleIds, removedRoleIds) {
    if (this.e.closed || !this.e.isAvailable()) return;
    this.e.store.transaction(() => {
      if (removedRoleIds.length) {
        const pending = this.db
          .prepare(
            "SELECT * FROM xp_personal_role_welcomes WHERE guild_id=? AND user_id=? AND state='pending'",
          )
          .all(this.e.guildId, userId);
        for (const welcome of pending)
          if (removedRoleIds.includes(welcome.role_id))
            this.cancelWelcome(welcome, 'ROLE_REMOVED');
      }
      if (
        !addedRoleIds.length ||
        !this.e.store.member(this.e.guildId, userId)?.active
      )
        return;
      const owners = this.settings().value.owners.filter(
        (owner) =>
          addedRoleIds.includes(owner.sharedRoleId) &&
          owner.hasDedicatedChannel &&
          owner.dedicatedChannelId &&
          owner.welcomeMessage?.trim(),
      );
      for (const owner of owners) {
        this.db
          .prepare(
            `
          INSERT INTO xp_personal_role_welcomes
            (guild_id,request_id,owner_id,user_id,role_id,channel_id,template,
              state,available_at,created_at)
          VALUES (?,?,?,?,?,?,?,'pending',?,?)
        `,
          )
          .run(
            this.e.guildId,
            randomBytes(12).toString('hex'),
            owner.userId,
            userId,
            owner.sharedRoleId,
            owner.dedicatedChannelId,
            owner.welcomeMessage,
            this.e.clock(),
            this.e.clock(),
          );
        this.hasWelcomes = true;
      }
    });
  }

  welcomeCurrent(welcome) {
    const owner = this.settings().value.owners.find(
      (row) => row.userId === welcome.owner_id,
    );
    return Boolean(
      owner?.hasDedicatedChannel &&
      owner.welcomeMessage?.trim() &&
      owner.dedicatedChannelId === welcome.channel_id &&
      owner.sharedRoleId === welcome.role_id &&
      this.e.store.member(this.e.guildId, welcome.user_id)?.active &&
      this.e.store.activityMembers
        .get(`${this.e.guildId}:${welcome.user_id}`)
        ?.roleIds.includes(welcome.role_id) &&
      this.db
        .prepare(
          "SELECT 1 FROM xp_personal_role_welcomes WHERE guild_id=? AND request_id=? AND state='pending'",
        )
        .get(this.e.guildId, welcome.request_id),
    );
  }

  cancelWelcome(welcome, reason) {
    const result = this.db
      .prepare(
        `
      UPDATE xp_personal_role_welcomes SET state='cancelled',finished_at=?,error_code=?
      WHERE guild_id=? AND request_id=? AND state='pending'
    `,
      )
      .run(this.e.clock(), reason, this.e.guildId, welcome.request_id);
    if (result.changes)
      this.e.audit(welcome.user_id, 'personalroles.welcome.cancelled', {
        requestId: welcome.request_id,
        reason,
      });
  }

  async deliverWelcome() {
    if (!this.hasWelcomes || this.e.clock() < this.nextWelcomeAt) return;
    const welcome = this.db
      .prepare(
        `
      SELECT * FROM xp_personal_role_welcomes
      WHERE guild_id=? AND state='pending' AND available_at<=?
      ORDER BY available_at,created_at,request_id LIMIT 1
    `,
      )
      .get(this.e.guildId, this.e.clock());
    if (!welcome) {
      this.hasWelcomes = this.pendingWelcomes();
      return;
    }
    const roles = this.e.store.activityMembers.get(
      `${this.e.guildId}:${welcome.user_id}`,
    );
    if (!roles && this.e.store.member(this.e.guildId, welcome.user_id)?.active)
      return;
    if (!this.welcomeCurrent(welcome)) {
      this.cancelWelcome(welcome, 'REGISTRATION_OR_ROLE_CHANGED');
      return;
    }
    this.nextWelcomeAt = this.e.clock() + 1000;
    try {
      this.e.assertAvailable();
      const message = await this.e.discord.personalRoleWelcome(
        welcome.channel_id,
        welcome.user_id,
        welcome.role_id,
        welcome.template,
        `w${welcome.request_id}`,
        () => this.welcomeCurrent(welcome),
      );
      if (!id(message?.id)) fail('UNAVAILABLE');
      this.db
        .prepare(
          `
        UPDATE xp_personal_role_welcomes SET state='sent',message_id=?,
          finished_at=?,error_code=NULL WHERE guild_id=? AND request_id=? AND state='pending'
      `,
        )
        .run(message.id, this.e.clock(), this.e.guildId, welcome.request_id);
    } catch (error) {
      if (
        error instanceof XpError &&
        error.code === 'PERSONAL_ROLE_WELCOME_CANCELLED'
      ) {
        this.cancelWelcome(welcome, 'REGISTRATION_OR_ROLE_CHANGED');
        return;
      }
      this.db
        .prepare(
          `
        UPDATE xp_personal_role_welcomes SET attempts=attempts+1,available_at=?,error_code=?
        WHERE guild_id=? AND request_id=? AND state='pending'
      `,
        )
        .run(
          this.e.clock() +
            Math.min(300000, 5000 * 2 ** Math.min(welcome.attempts, 6)),
          error instanceof XpError ? error.code : 'DISCORD_DELIVERY_FAILED',
          this.e.guildId,
          welcome.request_id,
        );
      this.diagnostic('PERSONAL_ROLE_WELCOME_FAILED', error, welcome.user_id);
    }
  }

  settings() {
    return this.e.store.settings(this.e.guildId, 'personalroles');
  }

  registration(userId) {
    const owner = this.settings().value.owners.find(
      (row) => row.userId === userId,
    );
    if (!owner) fail('PERSONAL_ROLE_OWNER_ONLY');
    return owner;
  }

  async authorize(userId, channelId, parentId) {
    this.registration(userId);
    const actor = await this.e.trusted(userId);
    const owner = this.registration(userId);
    const settings = this.settings();
    if (
      settings.value.channelIds.length &&
      !settings.value.channelIds.some(
        (channel) => channel === channelId || channel === parentId,
      )
    )
      fail('PERSONAL_ROLE_CHANNEL');
    return {
      actor,
      owner,
      settings,
      channelId,
      parentId,
      roleRevision: this.e.store.memberRoleRevision(this.e.guildId, userId),
    };
  }

  guard(context, roleId) {
    this.e.assertAvailable();
    this.e.assertGeneration(context.actor);
    if (this.settings().version !== context.settings.version)
      fail('PERSONAL_ROLE_STALE');
    const owner = this.registration(context.actor.userId);
    if (![owner.personalRoleId, owner.sharedRoleId].includes(roleId))
      fail('PERSONAL_ROLE_STALE');
    const observed = this.e.store.memberRoleRevision(
      this.e.guildId,
      context.actor.userId,
    );
    if (context.roleRevision !== undefined && context.roleRevision !== observed)
      fail('PERSONAL_ROLE_STALE');
  }

  async locked(context, work) {
    if (this.busy) fail('PERSONAL_ROLE_BUSY');
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }

  async role(context, roleId, roles = null) {
    this.guard(context, roleId);
    const current = roles ?? (await this.e.discord.roles());
    this.guard(context, roleId);
    const role = current.find((item) => item.id === roleId);
    assertPersonalRole(this.e.store, this.e.guildId, role);
    if (
      roleId === context.owner.sharedRoleId &&
      !sharedRoleRange(current).some((item) => item.id === roleId)
    )
      fail('PERSONAL_ROLE_BOUNDARIES');
    return role;
  }

  async edit(context, roleId, patch) {
    return this.locked(context, async () => {
      const role = await this.role(context, roleId);
      if (
        !patch ||
        !Object.keys(patch).length ||
        Object.keys(patch).some(
          (key) => !['name', 'colors', 'icon'].includes(key),
        )
      )
        fail('INVALID_TRANSACTION');
      if (
        patch.name !== undefined &&
        (typeof patch.name !== 'string' ||
          !patch.name.trim() ||
          patch.name.trim().length > 100)
      )
        fail('PERSONAL_ROLE_NAME');
      if (patch.colors !== undefined) {
        const colors = patch.colors;
        if (
          !colors ||
          Object.keys(colors).sort().join(',') !==
            'primary_color,secondary_color,tertiary_color' ||
          !integer(colors.primary_color, 0, 0xffffff) ||
          (colors.secondary_color !== null &&
            !integer(colors.secondary_color, 0, 0xffffff)) ||
          colors.tertiary_color !== null
        )
          fail('PERSONAL_ROLE_COLOR');
        if (colors.secondary_color !== null && !role.gradientAvailable)
          fail('PERSONAL_ROLE_GRADIENT');
      }
      if (patch.icon !== undefined && !role.iconAvailable)
        fail('PERSONAL_ROLE_ICON_FEATURE');
      if (
        patch.icon !== undefined &&
        patch.icon !== null &&
        (typeof patch.icon !== 'string' ||
          patch.icon.length > 350000 ||
          !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(
            patch.icon,
          ))
      )
        fail('PERSONAL_ROLE_ICON');
      const before = this.e.discord.personalRoleAppearance(roleId);
      await this.e.discord.editPersonalRole(
        roleId,
        {
          ...patch,
          ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
        },
        { guard: () => this.guard(context, roleId) },
      );
      this.e.audit(context.actor.userId, 'personalroles.edit', {
        roleId,
        fields: Object.keys(patch),
        ...(patch.name === undefined
          ? {}
          : { previousName: before.name, name: patch.name.trim() }),
        ...(patch.colors === undefined
          ? {}
          : {
              colors: [
                patch.colors.primary_color,
                ...(patch.colors.secondary_color === null
                  ? []
                  : [patch.colors.secondary_color]),
              ],
            }),
        ...(patch.icon === undefined
          ? {}
          : { iconState: patch.icon === null ? 'removed' : 'updated' }),
      });
      return { changed: true, before };
    });
  }

  async recipients(context) {
    const roleId = context.owner.sharedRoleId;
    if (!roleId) fail('PERSONAL_ROLE_NO_SHARED');
    await this.role(context, roleId);
    const holders = await this.e.discord.personalRoleMembers(roleId);
    this.guard(context, roleId);
    return holders
      .filter((member) => !member.bot)
      .sort(
        (a, b) =>
          a.displayName.localeCompare(b.displayName, 'ko') ||
          a.userId.localeCompare(b.userId),
      );
  }

  async share(context, userId, remove) {
    if (!id(userId)) fail('INVALID_MEMBER');
    const roleId = context.owner.sharedRoleId;
    if (!roleId) fail('PERSONAL_ROLE_NO_SHARED');
    return this.locked(context, async () => {
      const role = await this.role(context, roleId);
      const target =
        userId === context.actor.userId
          ? context.actor
          : await this.e.trusted(userId);
      const holders = await this.e.discord.personalRoleMembers(roleId);
      this.guard(context, roleId);
      const hasRole = holders.some((member) => member.userId === userId);
      if (hasRole === !remove) return { changed: false };
      if (!remove && holders.length >= context.owner.maxRecipients)
        fail('PERSONAL_ROLE_LIMIT');
      await this.e.discord[remove ? 'removeRole' : 'addRole'](userId, roleId, {
        joinedAt: target.joinedAt,
        role,
        personalRole: true,
        guard: () => {
          this.guard(context, roleId);
          this.e.assertGeneration(target);
        },
      });
      this.e.audit(
        context.actor.userId,
        remove ? 'personalroles.remove' : 'personalroles.give',
        {
          userId,
          roleId,
        },
      );
      return { changed: true };
    });
  }

  move(requestId) {
    return this.db
      .prepare(
        'SELECT * FROM xp_personal_role_moves WHERE guild_id=? AND request_id=?',
      )
      .get(this.e.guildId, requestId);
  }

  finish(move, actorId, refund) {
    return this.e.store.transaction(() => {
      const current = this.move(move.request_id);
      if (!current || !['pending', 'review'].includes(current.state))
        fail('PERSONAL_ROLE_STALE');
      let state = 'completed';
      if (refund) {
        const ledger = this.e.store.refundXp(
          this.e.guildId,
          move.user_id,
          move.amount_milli,
          `personalrole:${move.request_id}:refund`,
          move.reset_version,
          this.e.clock(),
        );
        state =
          ledger.kind === 'refund_forfeited' ? 'refund_forfeited' : 'refunded';
      }
      this.db
        .prepare(
          'UPDATE xp_personal_role_moves SET state=?,completed_at=? WHERE guild_id=? AND request_id=?',
        )
        .run(state, this.e.clock(), this.e.guildId, move.request_id);
      this.e.audit(actorId, 'personalroles.promotion', {
        requestId: move.request_id,
        userId: move.user_id,
        roleId: move.role_id,
        amountXp: move.amount_milli / 1000,
        state,
      });
      return { state, amountXp: move.amount_milli / 1000 };
    });
  }

  async promote(context, requestId, quotedCost) {
    const roleId = context.owner.sharedRoleId;
    if (!roleId) fail('PERSONAL_ROLE_NO_SHARED');
    if (!id(requestId)) fail('INVALID_KEY');
    assertXpRequestAge(this.db, requestId, this.e.clock());
    return this.locked(context, async () => {
      const previous = this.move(requestId);
      if (previous) {
        if (previous.user_id !== context.actor.userId) fail('FORBIDDEN');
        if (previous.state === 'completed')
          return {
            state: previous.state,
            amountXp: previous.amount_milli / 1000,
          };
        fail('PERSONAL_ROLE_PENDING');
      }
      if (!context.settings.value.shop.promotionEnabled)
        fail('PERSONAL_ROLE_PRODUCT_DISABLED');
      const roles = await this.e.discord.roles();
      const role = await this.role(context, roleId, roles);
      const range = sharedRoleRange(roles);
      const index = range.findIndex((item) => item.id === roleId);
      if (index === 0) return { highest: true };
      const above = range[index - 1];
      assertPersonalRole(this.e.store, this.e.guildId, above);
      if (role.position >= above.position) fail('PERSONAL_ROLE_BOUNDARIES');
      if (quotedCost !== context.settings.value.promotionCostXp)
        fail('PERSONAL_ROLE_STALE');
      const pending = this.db
        .prepare(
          "SELECT 1 FROM xp_personal_role_moves WHERE guild_id=? AND state IN ('pending','review') AND (user_id=? OR role_id=?)",
        )
        .get(this.e.guildId, context.actor.userId, roleId);
      if (pending) fail('PERSONAL_ROLE_PENDING');
      const last = this.db
        .prepare(
          "SELECT completed_at FROM xp_personal_role_moves WHERE guild_id=? AND user_id=? AND state='completed' ORDER BY completed_at DESC LIMIT 1",
        )
        .get(this.e.guildId, context.actor.userId);
      if (
        last &&
        last.completed_at + PERSONAL_ROLE_COOLDOWN_MS > this.e.clock()
      )
        throw Object.assign(new XpError('PERSONAL_ROLE_COOLDOWN'), {
          retryAfter:
            last.completed_at + PERSONAL_ROLE_COOLDOWN_MS - this.e.clock(),
        });
      this.e.store.transaction(() => {
        this.guard(context, roleId);
        const member = this.e.assertGeneration(context.actor);
        this.e.store.assertXpActive(this.e.guildId, context.actor.userId);
        this.e.change(
          context.actor.userId,
          -quotedCost * 1000,
          'personal_role_promotion',
          `personalrole:${requestId}:charge`,
          member,
        );
        this.db
          .prepare(
            `INSERT INTO xp_personal_role_moves
          (guild_id,request_id,user_id,role_id,above_role_id,amount_milli,reset_version,state,created_at)
          VALUES (?,?,?,?,?,?,?,'pending',?)`,
          )
          .run(
            this.e.guildId,
            requestId,
            context.actor.userId,
            roleId,
            above.id,
            quotedCost * 1000,
            member.reset_version,
            this.e.clock(),
          );
      });
      const move = this.move(requestId);
      try {
        await this.e.discord.promotePersonalRole(roleId, above.id, {
          guard: (current) => {
            this.guard(context, roleId);
            const latest = sharedRoleRange(current);
            const position = latest.findIndex((item) => item.id === roleId);
            if (position < 1 || latest[position - 1].id !== above.id)
              fail('PERSONAL_ROLE_STALE');
            assertPersonalRole(this.e.store, this.e.guildId, latest[position]);
            assertPersonalRole(
              this.e.store,
              this.e.guildId,
              latest[position - 1],
            );
          },
        });
      } catch (error) {
        if (
          error instanceof XpError ||
          [400, 403, 404].includes(error.status)
        ) {
          this.finish(move, context.actor.userId, true);
          throw error;
        }
        this.db
          .prepare(
            "UPDATE xp_personal_role_moves SET state='review' WHERE guild_id=? AND request_id=?",
          )
          .run(this.e.guildId, requestId);
        this.diagnostic(
          'PERSONAL_ROLE_PROMOTION_UNCERTAIN',
          error,
          context.actor.userId,
        );
        fail('PERSONAL_ROLE_PENDING');
      }
      try {
        const current = await this.e.discord.roles();
        const latest = sharedRoleRange(current);
        const position = latest.findIndex((item) => item.id === roleId);
        if (position < 0 || latest[position + 1]?.id !== above.id)
          fail('PERSONAL_ROLE_STALE');
        return this.finish(move, context.actor.userId, false);
      } catch (error) {
        this.db
          .prepare(
            "UPDATE xp_personal_role_moves SET state='review' WHERE guild_id=? AND request_id=?",
          )
          .run(this.e.guildId, requestId);
        this.diagnostic(
          'PERSONAL_ROLE_PROMOTION_UNCERTAIN',
          error,
          context.actor.userId,
        );
        fail('PERSONAL_ROLE_PENDING');
      }
    });
  }

  async purchase(context, requestId, product, quotedCost) {
    if (!['quota', 'channel', 'creation'].includes(product))
      fail('PERSONAL_ROLE_PRODUCT');
    return this.locked(context, async () => {
      this.e.assertAvailable();
      this.e.assertGeneration(context.actor);
      this.e.store.assertXpActive(this.e.guildId, context.actor.userId);
      const input = { key: requestId, product, quotedCost };
      const previous = this.e.requestRecord(
        'personalroles.purchase',
        context.actor,
        input,
      ).previous;
      if (previous !== undefined) {
        if (product === 'creation' && previous.state !== 'completed')
          fail('PERSONAL_ROLE_PENDING');
        return previous;
      }
      const roleId =
        product === 'quota'
          ? context.owner.sharedRoleId
          : context.owner.personalRoleId;
      if (!roleId) fail('PERSONAL_ROLE_NO_SHARED');
      await this.role(context, roleId);
      if (product === 'creation') return this.createSharedRole(context, input);
      const result = this.e.request(
        'personalroles.purchase',
        context.actor,
        input,
        () => {
          this.guard(context, roleId);
          const settings = this.settings();
          const owner = this.registration(context.actor.userId);
          const shop = settings.value.shop;
          if (!shop[`${product}Enabled`])
            fail('PERSONAL_ROLE_PRODUCT_DISABLED');
          if (quotedCost !== shop[`${product}CostXp`])
            fail('PERSONAL_ROLE_STALE');
          if (
            product === 'quota' &&
            owner.maxRecipients >= shop.quotaMaxRecipients
          )
            fail('PERSONAL_ROLE_MAXIMUM');
          if (product === 'channel' && owner.hasDedicatedChannel)
            fail('PERSONAL_ROLE_CHANNEL_OWNED');
          if (
            product === 'channel' &&
            owner.maxRecipients < shop.channelMinRecipients
          )
            fail('PERSONAL_ROLE_CHANNEL_MINIMUM');
          const updated = {
            ...owner,
            ...(product === 'quota'
              ? { maxRecipients: owner.maxRecipients + 1 }
              : { hasDedicatedChannel: true }),
          };
          const member = this.e.assertGeneration(context.actor);
          this.e.change(
            owner.userId,
            -quotedCost * 1000,
            'purchase',
            `personalrole:${requestId}:purchase`,
            member,
          );
          this.saveOwner(settings, updated, owner.userId);
          if (product === 'channel')
            this.db
              .prepare(
                `
              INSERT INTO xp_personal_role_notices
                (guild_id,request_id,user_id,role_id,channel_id,amount_xp,
                  state,available_at,created_at)
              VALUES (?,?,?,?,?,?,'pending',?,?)
            `,
              )
              .run(
                this.e.guildId,
                requestId,
                owner.userId,
                owner.personalRoleId,
                context.channelId,
                quotedCost,
                this.e.clock(),
                this.e.clock(),
              );
          this.e.audit(owner.userId, 'personalroles.purchase', {
            requestId,
            product,
            roleId:
              product === 'quota' ? owner.sharedRoleId : owner.personalRoleId,
            amountXp: quotedCost,
            maxRecipients: updated.maxRecipients,
            hasDedicatedChannel: updated.hasDedicatedChannel,
          });
          return {
            product,
            amountXp: quotedCost,
            maxRecipients: updated.maxRecipients,
            hasDedicatedChannel: updated.hasDedicatedChannel,
          };
        },
      );
      if (product === 'channel') this.hasNotices = true;
      return result;
    });
  }

  creation(requestId) {
    return this.db
      .prepare(
        'SELECT * FROM xp_personal_role_creations WHERE guild_id=? AND request_id=?',
      )
      .get(this.e.guildId, requestId);
  }

  finishCreation(creation, actorId, refund, context) {
    return this.e.store.transaction(() => {
      const row = this.creation(creation.request_id);
      if (!row || !['pending', 'review'].includes(row.state))
        fail('PERSONAL_ROLE_STALE');
      row.role_id ??= creation.role_id;
      let state = 'completed';
      if (refund) {
        const ledger = this.e.store.refundXp(
          this.e.guildId,
          row.user_id,
          row.amount_milli,
          `personalrole:creation:${row.request_id}:refund`,
          row.reset_version,
          this.e.clock(),
        );
        state =
          ledger.kind === 'refund_forfeited' ? 'refund_forfeited' : 'refunded';
      } else {
        this.guard(context, row.personal_role_id);
        const member = this.e.assertGeneration(context.actor);
        if (member.reset_version !== row.reset_version)
          fail('PERSONAL_ROLE_STALE');
        this.e.store.assertXpActive(this.e.guildId, row.user_id);
        const owner = this.registration(row.user_id);
        if (
          owner.personalRoleId !== row.personal_role_id ||
          (owner.sharedRoleId && owner.sharedRoleId !== row.role_id)
        )
          fail('PERSONAL_ROLE_STALE');
        this.saveOwner(
          this.settings(),
          { ...owner, sharedRoleId: row.role_id },
          actorId,
        );
      }
      const result = {
        product: 'creation',
        state,
        amountXp: row.amount_milli / 1000,
        roleId: row.role_id,
      };
      this.db
        .prepare(
          'UPDATE xp_personal_role_creations SET role_id=?,state=?,completed_at=? WHERE guild_id=? AND request_id=?',
        )
        .run(
          row.role_id,
          state,
          this.e.clock(),
          this.e.guildId,
          row.request_id,
        );
      this.db
        .prepare(
          "UPDATE xp_requests SET response_json=? WHERE guild_id=? AND user_id=? AND action='personalroles.purchase' AND request_key=?",
        )
        .run(
          JSON.stringify(result),
          this.e.guildId,
          row.user_id,
          row.request_id,
        );
      this.e.audit(actorId, 'personalroles.creation', {
        requestId: row.request_id,
        userId: row.user_id,
        ...result,
      });
      return result;
    });
  }

  async discardCreationRole(creation) {
    if (!creation.role_id) return;
    const guard = () => {
      if (
        this.settings().value.owners.some((owner) =>
          [owner.personalRoleId, owner.sharedRoleId].includes(creation.role_id),
        )
      )
        fail('PERSONAL_ROLE_CONFLICT');
    };
    guard();
    const roles = await this.e.discord.roles();
    if (roles.some((role) => role.id === creation.role_id)) {
      const settings = this.settings();
      const value = {
        ...settings.value,
        owners: settings.value.owners.map((owner) =>
          owner.userId === creation.user_id
            ? { ...owner, sharedRoleId: creation.role_id }
            : owner,
        ),
      };
      if (!validPersonalRoleSettings(value)) fail('PERSONAL_ROLE_CONFLICT');
      validatePersonalRoleRegistration(
        this.e.store,
        this.e.guildId,
        value,
        roles,
        creation.role_id,
      );
    }
    await this.e.discord.deleteCreatedPersonalRole(creation.role_id, { guard });
  }

  async positionCreation(creation, context) {
    if (
      this.e.assertGeneration(context.actor).reset_version !==
      creation.reset_version
    )
      fail('PERSONAL_ROLE_STALE');
    const roles = await this.e.discord.roles();
    this.guard(context, creation.personal_role_id);
    if (
      roles.find((role) => role.id === creation.role_id)?.name !==
      creation.role_name
    )
      fail('PERSONAL_ROLE_STALE');
    const settings = this.settings();
    const value = {
      ...settings.value,
      owners: settings.value.owners.map((owner) =>
        owner.userId === creation.user_id
          ? { ...owner, sharedRoleId: creation.role_id }
          : owner,
      ),
    };
    if (!validPersonalRoleSettings(value)) fail('PERSONAL_ROLE_CONFLICT');
    validatePersonalRoleRegistration(
      this.e.store,
      this.e.guildId,
      value,
      roles,
      creation.role_id,
    );
    const current =
      sharedRoleRange(roles).at(-1)?.id === creation.role_id
        ? roles
        : await this.e.discord.positionCreatedPersonalRole(creation.role_id, {
            guard: () => this.guard(context, creation.personal_role_id),
          });
    this.guard(context, creation.personal_role_id);
    if (sharedRoleRange(current).at(-1)?.id !== creation.role_id)
      fail('PERSONAL_ROLE_BOUNDARIES');
    if (
      current.find((role) => role.id === creation.role_id)?.name !==
      creation.role_name
    )
      fail('PERSONAL_ROLE_STALE');
    validatePersonalRoleRegistration(
      this.e.store,
      this.e.guildId,
      {
        ...settings.value,
        owners: settings.value.owners.map((owner) =>
          owner.userId === creation.user_id
            ? { ...owner, sharedRoleId: creation.role_id }
            : owner,
        ),
      },
      current,
    );
  }

  async createSharedRole(context, input) {
    const settings = this.settings();
    const owner = this.registration(context.actor.userId);
    if (owner.sharedRoleId) fail('PERSONAL_ROLE_SHARED_OWNED');
    if (!settings.value.shop.creationEnabled)
      fail('PERSONAL_ROLE_PRODUCT_DISABLED');
    if (input.quotedCost !== settings.value.shop.creationCostXp)
      fail('PERSONAL_ROLE_STALE');
    if (
      this.db
        .prepare(
          "SELECT 1 FROM xp_personal_role_creations WHERE guild_id=? AND user_id=? AND state IN ('pending','review')",
        )
        .get(this.e.guildId, owner.userId)
    )
      fail('PERSONAL_ROLE_PENDING');
    const roles = await this.e.discord.roles();
    sharedRoleRange(roles);
    const personal = await this.role(context, owner.personalRoleId, roles);
    const name = XP_KO.personalRoles.creationName(personal.name);
    if (name.length > 100) fail('PERSONAL_ROLE_CREATION_NAME');
    this.e.request('personalroles.purchase', context.actor, input, () => {
      this.guard(context, owner.personalRoleId);
      const member = this.e.assertGeneration(context.actor);
      this.e.change(
        owner.userId,
        -input.quotedCost * 1000,
        'purchase',
        `personalrole:creation:${input.key}:charge`,
        member,
      );
      this.db
        .prepare(
          `INSERT INTO xp_personal_role_creations
        (guild_id,request_id,user_id,personal_role_id,role_name,amount_milli,reset_version,state,created_at)
        VALUES (?,?,?,?,?,?,?,'pending',?)`,
        )
        .run(
          this.e.guildId,
          input.key,
          owner.userId,
          owner.personalRoleId,
          name,
          input.quotedCost * 1000,
          member.reset_version,
          this.e.clock(),
        );
      return {
        product: 'creation',
        state: 'pending',
        amountXp: input.quotedCost,
      };
    });
    try {
      await this.e.discord.createSharedPersonalRole(name, {
        requestId: input.key,
        guard: () => this.guard(context, owner.personalRoleId),
        onCreated: (roleId) =>
          this.db
            .prepare(
              'UPDATE xp_personal_role_creations SET role_id=? WHERE guild_id=? AND request_id=?',
            )
            .run(roleId, this.e.guildId, input.key),
      });
      const creation = this.creation(input.key);
      if (!id(creation.role_id)) fail('UNAVAILABLE');
      await this.positionCreation(creation, context);
      return this.finishCreation(creation, owner.userId, false, context);
    } catch (error) {
      const creation = this.creation(input.key);
      if (
        creation.role_id ||
        (error instanceof XpError && error.code !== 'UNAVAILABLE') ||
        [400, 403, 404].includes(error.status)
      ) {
        let refunded;
        try {
          await this.discardCreationRole(creation);
          refunded = this.finishCreation(creation, owner.userId, true);
        } catch (cleanupError) {
          this.diagnostic(
            'PERSONAL_ROLE_CREATION_CLEANUP_FAILED',
            cleanupError,
            owner.userId,
          );
        }
        if (refunded) {
          this.diagnostic('PERSONAL_ROLE_CREATION_FAILED', error, owner.userId);
          fail(
            refunded.state === 'refund_forfeited'
              ? 'PERSONAL_ROLE_CREATION_REFUND_FORFEITED'
              : 'PERSONAL_ROLE_CREATION_REFUNDED',
          );
        }
      }
      this.db
        .prepare(
          "UPDATE xp_personal_role_creations SET state='review' WHERE guild_id=? AND request_id=?",
        )
        .run(this.e.guildId, input.key);
      this.diagnostic('PERSONAL_ROLE_CREATION_UNCERTAIN', error, owner.userId);
      fail('PERSONAL_ROLE_PENDING');
    }
  }

  tick() {
    if (this.noticeRunning) return this.noticeRunning;
    if (this.welcomeGuildId !== this.e.guildId) {
      this.welcomeGuildId = this.e.guildId;
      this.hasWelcomes = this.pendingWelcomes();
      this.nextWelcomeAt = 0;
    }
    if (
      (!this.hasNotices && !this.hasWelcomes) ||
      this.e.closed ||
      !this.e.isAvailable()
    )
      return Promise.resolve();
    this.noticeRunning = (async () => {
      const deliveries = await Promise.allSettled([
        this.hasNotices ? this.deliverNotice() : Promise.resolve(),
        this.deliverWelcome(),
      ]);
      const failure = deliveries.find(
        (delivery) => delivery.status === 'rejected',
      );
      if (failure) throw failure.reason;
    })().finally(() => {
      this.noticeRunning = null;
    });
    return this.noticeRunning;
  }

  async deliverNotice() {
    const notice = this.db
      .prepare(
        `
      SELECT * FROM xp_personal_role_notices
      WHERE guild_id=? AND state='pending' AND available_at<=?
      ORDER BY available_at,request_id LIMIT 1
    `,
      )
      .get(this.e.guildId, this.e.clock());
    if (!notice) {
      this.hasNotices = Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM xp_personal_role_notices WHERE guild_id=? AND state='pending' LIMIT 1",
          )
          .get(this.e.guildId),
      );
      return;
    }
    try {
      this.e.assertAvailable();
      const message = await this.e.discord.personalRoleNotice(
        notice.channel_id,
        {
          content: `<@&${PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID}>`,
          embeds: [
            {
              title: XP_KO.personalRoles.channelNoticeTitle,
              color: 0x49dccf,
              description: XP_KO.personalRoles.channelNotice(
                notice.user_id,
                notice.amount_xp,
              ),
            },
          ],
        },
        `p${notice.request_id}`,
      );
      if (!id(message?.id)) fail('UNAVAILABLE');
      this.db
        .prepare(
          `
        UPDATE xp_personal_role_notices SET state='sent',message_id=?,
          notified_at=?,error_code=NULL WHERE guild_id=? AND request_id=?
      `,
        )
        .run(message.id, this.e.clock(), this.e.guildId, notice.request_id);
    } catch (error) {
      this.db
        .prepare(
          `
        UPDATE xp_personal_role_notices SET attempts=attempts+1,
          available_at=?,error_code=? WHERE guild_id=? AND request_id=?
      `,
        )
        .run(
          this.e.clock() +
            Math.min(300000, 5000 * 2 ** Math.min(notice.attempts, 6)),
          error instanceof XpError ? error.code : 'DISCORD_DELIVERY_FAILED',
          this.e.guildId,
          notice.request_id,
        );
      this.diagnostic('PERSONAL_ROLE_NOTICE_FAILED', error, notice.user_id);
    }
  }

  async ranking(context) {
    const roles = await this.e.discord.roles();
    this.guard(context, context.owner.personalRoleId);
    const owners = new Map(
      this.settings()
        .value.owners.filter((owner) => owner.sharedRoleId)
        .map((owner) => [owner.sharedRoleId, owner.userId]),
    );
    return sharedRoleRange(roles).map((role, index) => ({
      rank: index + 1,
      userId: owners.get(role.id) ?? null,
      roleId: role.id,
    }));
  }

  status(actor) {
    this.e.allowed(actor, 'personalroles.manage');
    return {
      items: this.db
        .prepare(
          `SELECT request_id AS requestId,user_id AS userId,role_id AS roleId,
        above_role_id AS aboveRoleId,amount_milli/1000 AS amountXp,state,created_at AS createdAt,
        'promotion' AS product,NULL AS roleName
        FROM xp_personal_role_moves WHERE guild_id=? AND state IN ('pending','review')
        UNION ALL
        SELECT request_id,user_id,role_id,NULL,amount_milli/1000,state,created_at,'creation',role_name
        FROM xp_personal_role_creations WHERE guild_id=? AND state IN ('pending','review')
        ORDER BY createdAt LIMIT 100`,
        )
        .all(this.e.guildId, this.e.guildId),
    };
  }

  async review(actor, input) {
    this.e.allowed(actor, 'personalroles.manage');
    if (
      !id(input.requestId) ||
      !['complete', 'refund'].includes(input.resolution) ||
      Object.keys(input).some(
        (key) => !['requestId', 'resolution', 'roleId'].includes(key),
      ) ||
      (input.roleId !== undefined && input.roleId !== null && !id(input.roleId))
    )
      fail('INVALID_TRANSACTION');
    return this.locked({ actor }, async () => {
      const current = await this.e.trusted(actor.userId);
      this.e.allowed(current, 'personalroles.manage');
      const creation = this.creation(input.requestId);
      if (creation) {
        if (!['pending', 'review'].includes(creation.state))
          fail('PERSONAL_ROLE_STALE');
        if (
          input.roleId &&
          creation.role_id &&
          input.roleId !== creation.role_id
        )
          fail('PERSONAL_ROLE_STALE');
        if (input.roleId && !creation.role_id) {
          if (input.resolution !== 'complete') fail('PERSONAL_ROLE_STALE');
          creation.role_id = input.roleId;
        }
        if (input.resolution === 'refund') {
          await this.discardCreationRole(creation);
          return this.finishCreation(creation, actor.userId, true);
        }
        if (!id(creation.role_id)) fail('PERSONAL_ROLE_STALE');
        const context = await this.authorize(
          creation.user_id,
          this.settings().value.channelIds[0] ?? null,
        );
        await this.positionCreation(creation, context);
        return this.finishCreation(creation, actor.userId, false, context);
      }
      if (input.roleId !== undefined) fail('INVALID_TRANSACTION');
      const move = this.move(input.requestId);
      if (!move || !['pending', 'review'].includes(move.state))
        fail('PERSONAL_ROLE_STALE');
      return this.finish(move, actor.userId, input.resolution === 'refund');
    });
  }
}
