import { randomBytes } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { CASINO_BAN_ROLE_ID } from './xp-games.js';
import { cancelMemberPvp } from './xp-pvp.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { XP_OWNER_ID } from './xp-settings.js';
import { roundXpMilli } from './xp.js';

const DAY_MS = 86400000;
const token = () => randomBytes(16).toString('hex');
const cost = (xpMilli) =>
  Math.min(xpMilli, Math.max(10000000, roundXpMilli(Math.floor(xpMilli / 2))));
const fail = (code) => {
  throw new XpError(code);
};

export class XpCasinoBan {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.processing = new Map();
    this.lastQuotePrune = -Infinity;
  }

  get(userId) {
    return this.db
      .prepare(
        'SELECT * FROM xp_casino_bans WHERE guild_id = ? AND user_id = ?',
      )
      .get(this.e.guildId, userId);
  }

  view(row) {
    return {
      id: row.id,
      userId: row.user_id,
      expiresAt: row.expires_at,
      remainingMs:
        row.expires_at === null
          ? null
          : Math.max(0, row.expires_at - this.e.clock()),
      state: row.state,
      rolePresent: Boolean(row.role_present),
      errorCode: row.error_code,
    };
  }

  assertAllowed(actor) {
    if (actor.roleIds.includes(CASINO_BAN_ROLE_ID) || this.get(actor.userId))
      fail('CASINO_BANNED');
  }

  assertAdmin(actor) {
    if (actor.userId === XP_OWNER_ID) return;
    const roles = this.e.store.settings(this.e.guildId, 'casinoban').value
      .adminRoleIds;
    if (!actor.roleIds.some((id) => roles.includes(id))) fail('FORBIDDEN');
  }

  stopGames(userId) {
    const lease = this.e.activeGames.get(userId);
    if (lease) {
      lease.controller.abort();
      this.e.store.releaseGameXp(this.e.guildId, userId, lease);
    }
    cancelMemberPvp(
      this.e.store,
      this.e.guildId,
      userId,
      this.e.clock(),
      'CASINO_BANNED',
    );
  }

  observe(member) {
    if (member.bot || !Array.isArray(member.roleIds)) return;
    const row = this.get(member.userId);
    const hasRole = member.roleIds.includes(CASINO_BAN_ROLE_ID);
    if (
      (hasRole && row?.role_present && row.state !== 'granting') ||
      (!hasRole && (!row || (row.state === 'granting' && !row.role_present)))
    )
      return;
    this.e.store.transaction(() => {
      if (hasRole) {
        if (!row) {
          this.db
            .prepare(
              `INSERT INTO xp_casino_bans
                (id, guild_id, user_id, state, role_present, next_attempt_at, created_at)
              VALUES (?, ?, ?, 'active', 1, 9007199254740991, ?)`,
            )
            .run(token(), this.e.guildId, member.userId, this.e.clock());
          this.e.audit('system', 'casinoban.manual', { userId: member.userId });
          this.stopGames(member.userId);
        } else if (!row.role_present || row.state === 'granting') {
          this.db
            .prepare(
              `UPDATE xp_casino_bans SET role_present = 1,
                state = CASE WHEN state = 'granting' THEN 'active' ELSE state END,
                attempts = 0, error_code = NULL,
                next_attempt_at = CASE WHEN state = 'granting'
                  THEN COALESCE(expires_at, 9007199254740991) ELSE next_attempt_at END
              WHERE id = ?`,
            )
            .run(row.id);
        }
      } else if (row && (row.state !== 'granting' || row.role_present)) {
        this.finish(row);
      }
    });
  }

  reconcile(members) {
    const humans = members.filter((member) => !member.bot);
    const present = new Set(humans.map((member) => member.userId));
    this.e.store.transaction(() => {
      for (const member of humans) this.observe(member);
      for (const row of this.db
        .prepare('SELECT * FROM xp_casino_bans WHERE guild_id = ?')
        .all(this.e.guildId))
        if (!present.has(row.user_id)) this.finish(row);
    });
  }

  roleDeleted() {
    this.e.store.transaction(() => {
      for (const row of this.db
        .prepare('SELECT * FROM xp_casino_bans WHERE guild_id = ?')
        .all(this.e.guildId))
        this.finish(row);
    });
  }

  finish(row) {
    this.db.prepare('DELETE FROM xp_casino_bans WHERE id = ?').run(row.id);
    this.db
      .prepare('DELETE FROM xp_casino_quotes WHERE ban_id = ?')
      .run(row.id);
    this.e.audit('system', 'casinoban.removed', {
      userId: row.user_id,
      id: row.id,
    });
  }

  async execute(action, actor, input) {
    if (action === 'casinoban.grant') return this.grant(actor, input);
    if (action === 'casinoban.release') return this.release(actor, input);
    if (action === 'casinoban.cancel') {
      if (
        Object.keys(input).some((key) => key !== 'quoteId') ||
        typeof input.quoteId !== 'string'
      )
        fail('INVALID_TRANSACTION');
      const result = this.db
        .prepare(
          'DELETE FROM xp_casino_quotes WHERE id = ? AND guild_id = ? AND user_id = ?',
        )
        .run(input.quoteId, this.e.guildId, actor.userId);
      if (!result.changes) fail('CASINO_QUOTE_STALE');
      return { cancelled: true };
    }
    if (action === 'casinoban.list') {
      this.e.allowed(actor, 'casinoban.manage');
      if (
        Object.keys(input).some((key) => key !== 'after') ||
        (input.after !== undefined &&
          input.after !== null &&
          (typeof input.after !== 'string' || !/^\d{17,20}$/.test(input.after)))
      )
        fail('INVALID_CURSOR');
      const rows = this.db
        .prepare(
          `SELECT * FROM xp_casino_bans WHERE guild_id = ?
            AND user_id > ? ORDER BY user_id LIMIT 51`,
        )
        .all(this.e.guildId, input.after ?? '');
      const items = rows.slice(0, 50).map((row) => this.view(row));
      return this.e.store.withMemberNames(this.e.guildId, {
        items,
        nextCursor: rows.length > 50 ? items.at(-1).userId : null,
      });
    }
    if (
      !['casinoban.status', 'casinoban.quote'].includes(action) ||
      Object.keys(input).length
    )
      fail('INVALID_TRANSACTION');
    const row = this.get(actor.userId);
    if (!row) fail('CASINO_BAN_NOT_FOUND');
    const status = this.view(row);
    if (action === 'casinoban.status') return status;
    if (
      row.state !== 'active' ||
      (row.expires_at !== null && row.expires_at <= this.e.clock())
    )
      fail('CASINO_BAN_PENDING');
    const member = this.e.assertGeneration(actor);
    const id = token();
    const amountMilli = cost(member.xp_milli);
    const expiresAt = this.e.clock() + 600000;
    this.db
      .prepare(
        `INSERT INTO xp_casino_quotes
          (id, guild_id, user_id, ban_id, amount_milli, generation, reset_version, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        this.e.guildId,
        actor.userId,
        row.id,
        amountMilli,
        member.generation,
        member.reset_version,
        expiresAt,
      );
    return { ...status, quoteId: id, amountXp: amountMilli / 1000, expiresAt };
  }

  async grant(actor, input) {
    if (
      Object.keys(input).some(
        (key) => !['key', 'userId', 'days'].includes(key),
      ) ||
      (input.userId !== undefined &&
        (typeof input.userId !== 'string' || !/^\d{17,20}$/.test(input.userId)))
    )
      fail('INVALID_TRANSACTION');
    const userId = input.userId ?? actor.userId;
    if (userId !== actor.userId) this.assertAdmin(actor);
    const days = input.days ?? 1;
    const expiresAt = this.e.clock() + days * DAY_MS;
    if (
      !Number.isSafeInteger(days) ||
      days < 1 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt > 8640000000000000
    )
      fail('INVALID_CASINO_DAYS');
    const target =
      userId === actor.userId ? actor : await this.e.trusted(userId);
    const roles = await this.e.discord.roles();
    const role = roles.find((item) => item.id === CASINO_BAN_ROLE_ID);
    if (!role?.manageable || role.managed) fail('CASINO_BAN_ROLE');
    const currentActor = await this.e.trusted(actor.userId);
    const result = this.e.request(
      'casinoban.grant',
      currentActor,
      input,
      () => {
        if (userId !== currentActor.userId) this.assertAdmin(currentActor);
        this.e.assertGeneration(target);
        if (this.get(userId)) fail('CASINO_BAN_ALREADY');
        const id = token();
        this.db
          .prepare(
            `INSERT INTO xp_casino_bans
            (id, guild_id, user_id, expires_at, state, created_at)
          VALUES (?, ?, ?, ?, 'granting', ?)`,
          )
          .run(id, this.e.guildId, userId, expiresAt, this.e.clock());
        this.stopGames(userId);
        this.e.audit(actor.userId, 'casinoban.grant', {
          id,
          userId,
          days,
          expiresAt,
        });
        return { id, userId, expiresAt };
      },
    );
    await this.process(userId);
    const row = this.get(userId);
    return {
      ...result,
      state: row?.id === result.id ? row.state : 'removed',
    };
  }

  async release(actor, input) {
    if (
      Object.keys(input).some((key) => !['key', 'quoteId'].includes(key)) ||
      typeof input.quoteId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(input.quoteId)
    )
      fail('INVALID_TRANSACTION');
    const result = this.e.request('casinoban.release', actor, input, () => {
      const quote = this.db
        .prepare(
          'SELECT * FROM xp_casino_quotes WHERE id = ? AND guild_id = ? AND user_id = ?',
        )
        .get(input.quoteId, this.e.guildId, actor.userId);
      if (!quote || quote.expires_at <= this.e.clock())
        fail('CASINO_QUOTE_STALE');
      const row = this.get(actor.userId);
      const member = this.e.assertGeneration(actor, quote);
      if (
        !row ||
        row.id !== quote.ban_id ||
        row.state !== 'active' ||
        (row.expires_at !== null && row.expires_at <= this.e.clock()) ||
        cost(member.xp_milli) !== quote.amount_milli
      )
        fail('CASINO_QUOTE_STALE');
      this.e.change(
        actor.userId,
        -quote.amount_milli,
        'casino_release',
        `casinoban:${row.id}:release`,
        member,
      );
      this.db
        .prepare(
          `UPDATE xp_casino_bans SET state = 'removing', attempts = 0,
            next_attempt_at = 0, error_code = NULL WHERE id = ?`,
        )
        .run(row.id);
      this.e.audit(actor.userId, 'casinoban.release', {
        id: row.id,
        amountXp: quote.amount_milli / 1000,
      });
      return { id: row.id, amountXp: quote.amount_milli / 1000 };
    });
    await this.process(actor.userId);
    return {
      ...result,
      pending: this.get(actor.userId)?.id === result.id,
    };
  }

  process(userId) {
    const existing = this.processing.get(userId);
    if (existing) return existing;
    const operation = this.runJob(userId).finally(() => {
      this.processing.delete(userId);
    });
    this.processing.set(userId, operation);
    return operation;
  }

  async member(userId) {
    const revision = this.e.store.memberRoleRevision(this.e.guildId, userId);
    const member = await this.e.discord.member(userId);
    this.e.assertAvailable();
    if (revision !== this.e.store.memberRoleRevision(this.e.guildId, userId))
      fail('UNAVAILABLE');
    return member;
  }

  async runJob(userId) {
    let row = this.get(userId);
    if (!row || row.next_attempt_at > this.e.clock()) return;
    if (row.expires_at !== null && row.expires_at <= this.e.clock()) {
      this.db
        .prepare("UPDATE xp_casino_bans SET state = 'removing' WHERE id = ?")
        .run(row.id);
      row = this.get(userId);
    }
    if (row.state === 'active') return;
    try {
      this.e.assertAvailable();
      const member = await this.member(userId);
      if (!member) {
        this.e.store.transaction(() => this.finish(row));
        return;
      }
      this.observe(member);
      if (this.get(userId)?.id !== row.id) return;
      const removing = row.state === 'removing';
      if (member.roleIds.includes(CASINO_BAN_ROLE_ID) !== !removing)
        await this.e.discord[removing ? 'removeRole' : 'addRole'](
          userId,
          CASINO_BAN_ROLE_ID,
          {
            joinedAt: member.joinedAt,
            guard: () => {
              this.e.assertAvailable();
              const current = this.get(userId);
              if (
                current?.id !== row.id ||
                (current.state === 'removing') !== removing ||
                (!removing &&
                  current.expires_at !== null &&
                  current.expires_at <= this.e.clock())
              )
                fail('CASINO_QUOTE_STALE');
            },
          },
        );
      const verified = await this.member(userId);
      if (
        verified &&
        verified.roleIds.includes(CASINO_BAN_ROLE_ID) === removing
      )
        fail('CASINO_BAN_ROLE');
      if (this.get(userId)?.id !== row.id) return;
      this.e.store.transaction(() => {
        if (removing || !verified) this.finish(row);
        else this.observe(verified);
      });
    } catch (error) {
      const code =
        error instanceof XpError ? error.code : 'DISCORD_UNAVAILABLE';
      const retryAfterMs = Number.isFinite(error.retryAfter)
        ? Math.min(86400000, Math.max(0, Math.ceil(error.retryAfter)))
        : 0;
      this.db
        .prepare(
          `UPDATE xp_casino_bans SET attempts = attempts + 1,
            error_code = ?, next_attempt_at = ? WHERE id = ? AND state != 'active'`,
        )
        .run(
          code,
          this.e.clock() +
            Math.max(
              Math.min(60000, 1000 * 2 ** Math.min(row.attempts, 6)),
              retryAfterMs,
            ),
          row.id,
        );
      recordXpDiagnostic(
        this.e.store,
        this.e.guildId,
        {
          source: 'runtime',
          code: 'CASINO_ROLE_RETRY',
          level: 'warning',
          userId,
        },
        error,
      );
    }
  }

  async tick() {
    if (this.e.clock() - this.lastQuotePrune >= 60000) {
      this.db
        .prepare('DELETE FROM xp_casino_quotes WHERE expires_at <= ?')
        .run(this.e.clock());
      this.lastQuotePrune = this.e.clock();
    }
    const row = this.db
      .prepare(
        `SELECT user_id FROM xp_casino_bans WHERE guild_id = ?
          AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 1`,
      )
      .get(this.e.guildId, this.e.clock());
    if (row) await this.process(row.user_id);
  }
}
