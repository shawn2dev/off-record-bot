import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';

export const SANCTION_COMMANDS = ['warn', 'deduct', 'kick', 'ban', 'check'];
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const fail = (code) => {
  throw new XpError(code);
};
const validRoles = (roles) =>
  Array.isArray(roles) &&
  roles.length <= 100 &&
  roles.every(snowflake) &&
  new Set(roles).size === roles.length;
export function validSanctionSettings(value) {
  return Boolean(
    value &&
    Number.isSafeInteger(value.banThreshold) &&
    value.banThreshold >= 0 &&
    value.banThreshold <= 1000000 &&
    validRoles(value.verbalCheckRoles) &&
    value.commandRoles &&
    !Array.isArray(value.commandRoles) &&
    Object.keys(value.commandRoles).sort().join(',') ===
      [...SANCTION_COMMANDS].sort().join(',') &&
    SANCTION_COMMANDS.every((command) =>
      validRoles(value.commandRoles[command]),
    ),
  );
}
const shape = (row) => ({
  id: row.id,
  userId: row.user_id,
  actorId: row.actor_id,
  kind: row.kind,
  warningType: row.warning_type,
  amount: row.amount,
  countAfter: row.count_after,
  reason: row.reason,
  state: row.state,
  errorCode: row.error_code,
  createdAt: row.created_at,
});

export class XpSanctions {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.processing = new Map();
    this.running = null;
  }

  settings() {
    return this.e.store.settings(this.e.guildId, 'sanctions');
  }

  count(userId, warningType = 'warn') {
    if (!['warn', 'verbal'].includes(warningType)) fail('SANCTION_INVALID');
    const column = warningType === 'verbal' ? 'verbal_count' : 'count';
    return (
      this.db
        .prepare(
          `SELECT ${column} AS count FROM xp_sanction_counts WHERE guild_id=? AND user_id=?`,
        )
        .get(this.e.guildId, userId)?.count ?? 0
    );
  }

  authorize(actor, command) {
    const roles = this.settings().value.commandRoles[command];
    if (
      !roles ||
      (roles.length && !actor.roleIds.some((id) => roles.includes(id)))
    ) {
      fail('SANCTION_FORBIDDEN');
    }
  }

  event(id) {
    return this.db
      .prepare('SELECT * FROM xp_sanction_events WHERE guild_id=? AND id=?')
      .get(this.e.guildId, id);
  }

  insert(
    actorId,
    userId,
    kind,
    requestId,
    amount,
    countAfter,
    reason,
    threshold = 0,
    targetJoinedAt = null,
    warningType = 'warn',
  ) {
    return Number(
      this.db
        .prepare(
          `INSERT INTO xp_sanction_events
      (guild_id,request_id,actor_id,user_id,kind,amount,count_after,reason,threshold,target_joined_at,state,created_at,updated_at,warning_type)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          this.e.guildId,
          requestId,
          actorId,
          userId,
          kind,
          amount,
          countAfter,
          reason,
          threshold,
          targetJoinedAt,
          ['warn', 'deduct'].includes(kind) ? 'recorded' : 'pending',
          this.e.clock(),
          this.e.clock(),
          warningType,
        ).lastInsertRowid,
    );
  }

  audit(event) {
    this.db
      .prepare(
        `INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at)
      VALUES(?,?,?,?,?)`,
      )
      .run(
        this.e.guildId,
        event.actor_id,
        `sanctions.${event.kind}`,
        JSON.stringify(shape(event)),
        this.e.clock(),
      );
  }

  queueBan(actorId, userId, requestId, threshold, reason) {
    const pending = this.db
      .prepare(
        `SELECT id FROM xp_sanction_events
      WHERE guild_id=? AND user_id=? AND kind='auto-ban' AND state='pending' LIMIT 1`,
      )
      .get(this.e.guildId, userId);
    return (
      pending?.id ??
      this.insert(
        actorId,
        userId,
        'auto-ban',
        requestId,
        0,
        this.count(userId),
        reason,
        threshold,
      )
    );
  }

  applyExisting(actorId, version) {
    const threshold = this.settings().value.banThreshold;
    if (!threshold) return 0;
    return this.e.store.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT c.user_id FROM xp_sanction_counts c
        JOIN xp_members m USING(guild_id,user_id)
        WHERE c.guild_id=? AND c.count>=? AND m.active=1 ORDER BY c.user_id`,
        )
        .all(this.e.guildId, threshold);
      for (const row of rows)
        this.queueBan(
          actorId,
          row.user_id,
          `settings:${version}:${row.user_id}`,
          threshold,
          'SANCTION_THRESHOLD_CHANGED',
        );
      return rows.length;
    });
  }

  async execute(command, actor, input) {
    this.authorize(actor, command);
    const userId =
      command === 'check' ? (input.userId ?? actor.userId) : input.userId;
    if (!snowflake(userId)) fail('INVALID_MEMBER');
    if (command === 'check') {
      const settings = this.settings().value;
      const showVerbal = settings.verbalCheckRoles.some((id) =>
        actor.roleIds.includes(id),
      );
      const counts = this.db
        .prepare(
          'SELECT count,verbal_count AS verbalCount FROM xp_sanction_counts WHERE guild_id=? AND user_id=?',
        )
        .get(this.e.guildId, userId);
      return {
        userId,
        count: counts?.count ?? 0,
        ...(showVerbal ? { verbalCount: counts?.verbalCount ?? 0 } : {}),
        banThreshold: settings.banThreshold,
        items: this.db
          .prepare(
            `SELECT * FROM xp_sanction_events
          WHERE guild_id=? AND user_id=? ${showVerbal ? '' : "AND warning_type='warn'"}
          ORDER BY id DESC LIMIT 10`,
          )
          .all(this.e.guildId, userId)
          .map(shape),
      };
    }
    if (!snowflake(input.requestId)) fail('STALE_REQUEST');
    const warningType = ['warn', 'deduct'].includes(command)
      ? (input.warningType ?? 'warn')
      : 'warn';
    if (!['warn', 'verbal'].includes(warningType)) fail('SANCTION_INVALID');
    const amount = ['warn', 'deduct'].includes(command) ? input.amount : 0;
    const reason = ['warn', 'deduct'].includes(command)
      ? input.reason?.trim()
      : command;
    if (
      ['warn', 'deduct'].includes(command) &&
      (!Number.isSafeInteger(amount) ||
        amount < 1 ||
        amount > 1000 ||
        typeof reason !== 'string' ||
        !reason ||
        reason.length > 500)
    ) {
      fail('SANCTION_INVALID');
    }
    const saved = this.db
      .prepare(
        `SELECT * FROM xp_sanction_events
      WHERE guild_id=? AND request_id=?`,
      )
      .get(this.e.guildId, input.requestId);
    if (saved) {
      if (
        saved.kind !== command ||
        saved.warning_type !== warningType ||
        saved.user_id !== userId ||
        saved.actor_id !== actor.userId ||
        saved.amount !== amount ||
        saved.reason !== reason
      )
        fail('STALE_REQUEST');
      return this.result(saved);
    }
    const target =
      command === 'ban' ? null : await this.e.discord.member(userId);
    if (command !== 'ban' && !target) fail('INVALID_MEMBER');
    this.e.assertAvailable();
    const currentActor = await this.e.trusted(actor.userId);
    this.authorize(currentActor, command);
    const id = this.e.store.transaction(() => {
      const duplicate = this.db
        .prepare(
          `SELECT * FROM xp_sanction_events
        WHERE guild_id=? AND request_id=?`,
        )
        .get(this.e.guildId, input.requestId);
      if (duplicate) {
        if (
          duplicate.kind !== command ||
          duplicate.warning_type !== warningType ||
          duplicate.user_id !== userId ||
          duplicate.actor_id !== actor.userId ||
          duplicate.amount !== amount ||
          duplicate.reason !== reason
        )
          fail('STALE_REQUEST');
        return duplicate.id;
      }
      const count = this.count(userId, warningType);
      if (command === 'deduct' && amount > count)
        fail('SANCTION_DEDUCT_EXCESS');
      const next =
        command === 'warn'
          ? count + amount
          : command === 'deduct'
            ? count - amount
            : count;
      if (next > 1000000) fail('SANCTION_COUNT_LIMIT');
      if (['warn', 'deduct'].includes(command)) {
        const column = warningType === 'verbal' ? 'verbal_count' : 'count';
        this.db
          .prepare(
            `INSERT INTO xp_sanction_counts(guild_id,user_id,count,verbal_count,updated_at)
          VALUES(?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET ${column}=excluded.${column},updated_at=excluded.updated_at`,
          )
          .run(
            this.e.guildId,
            userId,
            warningType === 'warn' ? next : 0,
            warningType === 'verbal' ? next : 0,
            this.e.clock(),
          );
      }
      const eventId = this.insert(
        actor.userId,
        userId,
        command,
        input.requestId,
        amount,
        next,
        reason,
        0,
        command === 'kick' ? target.joinedAt : null,
        warningType,
      );
      this.audit(this.event(eventId));
      const threshold = this.settings().value.banThreshold;
      if (
        command === 'warn' &&
        warningType === 'warn' &&
        threshold > 0 &&
        next >= threshold
      ) {
        this.queueBan(
          actor.userId,
          userId,
          `auto:${input.requestId}`,
          threshold,
          'SANCTION_THRESHOLD_REACHED',
        );
      }
      return eventId;
    });
    return this.result(this.event(id));
  }

  async result(event) {
    if (['kick', 'ban'].includes(event.kind)) {
      if (event.state === 'pending') await this.deliver(event.id);
      return shape(this.event(event.id));
    }
    let automatic = null;
    if (event.kind === 'warn' && event.warning_type === 'warn') {
      const pending = this.db
        .prepare(
          `SELECT id FROM xp_sanction_events
        WHERE guild_id=? AND user_id=? AND kind='auto-ban' AND state='pending' ORDER BY id LIMIT 1`,
        )
        .get(this.e.guildId, event.user_id);
      if (pending) {
        await this.deliver(pending.id);
        automatic = shape(this.event(pending.id));
      }
    }
    return { ...shape(event), automatic };
  }

  deliver(id) {
    if (this.processing.has(id)) return this.processing.get(id);
    const task = this.runDelivery(id).finally(() => this.processing.delete(id));
    this.processing.set(id, task);
    return task;
  }

  async runDelivery(id) {
    const event = this.event(id);
    if (!event || event.state !== 'pending') return;
    this.e.assertAvailable();
    let state = 'succeeded';
    let errorCode = null;
    try {
      const actor =
        event.kind === 'auto-ban' ? null : await this.e.trusted(event.actor_id);
      const guard = () => {
        this.e.assertAvailable();
        if (actor) this.authorize(actor, event.kind);
        if (event.kind === 'auto-ban') {
          const current = this.settings().value.banThreshold;
          if (
            !current ||
            this.count(event.user_id) < Math.max(current, event.threshold)
          ) {
            fail('SANCTION_NO_LONGER_REQUIRED');
          }
        }
      };
      guard();
      await this.e.discord.sanction(
        event.kind === 'kick' ? 'kick' : 'ban',
        event.user_id,
        event.reason,
        guard,
        { joinedAt: event.target_joined_at },
      );
    } catch (error) {
      if (error.code === 'SANCTION_NO_LONGER_REQUIRED') state = 'cancelled';
      else {
        state = 'failed';
        errorCode = [
          'SANCTION_TARGET_PROTECTED',
          'SANCTION_TARGET_CHANGED',
          'SANCTION_FORBIDDEN',
          'SANCTION_BOT_PERMISSION',
        ].includes(error.code)
          ? error.code
          : 'SANCTION_DELIVERY_FAILED';
        recordXpDiagnostic(
          this.e.store,
          this.e.guildId,
          {
            source: 'sanctions',
            code: errorCode,
            level: 'error',
            userId: event.user_id,
            jobId: id,
          },
          error,
        );
      }
    }
    this.e.store.transaction(() => {
      this.db
        .prepare(
          'UPDATE xp_sanction_events SET state=?,error_code=?,updated_at=? WHERE id=? AND guild_id=?',
        )
        .run(state, errorCode, this.e.clock(), id, this.e.guildId);
      this.audit(this.event(id));
    });
  }

  tick() {
    if (this.running) return this.running;
    const row = this.db
      .prepare(
        `SELECT id FROM xp_sanction_events
      WHERE guild_id=? AND state='pending' ORDER BY id LIMIT 1`,
      )
      .get(this.e.guildId);
    if (!row) return Promise.resolve();
    this.running = this.deliver(row.id).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  list({ count = null, userId = null, limit = 50 } = {}) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (count !== null && (!Number.isSafeInteger(count) || count < 0)) ||
      (userId !== null && !snowflake(userId)) ||
      (count === null) !== (userId === null)
    )
      fail('INVALID_CURSOR');
    const rows = this.db
      .prepare(
        `SELECT c.user_id AS userId,c.count,c.verbal_count AS verbalCount,c.updated_at AS updatedAt
      FROM xp_sanction_counts c JOIN xp_members m USING(guild_id,user_id)
      WHERE c.guild_id=? AND (c.count>0 OR c.verbal_count>0) AND m.active=1
        ${count === null ? '' : 'AND (c.count<? OR (c.count=? AND c.user_id>?))'}
      ORDER BY c.count DESC,c.user_id ASC LIMIT ?`,
      )
      .all(
        this.e.guildId,
        ...(count === null ? [] : [count, count, userId]),
        limit + 1,
      );
    const items = rows.slice(0, limit);
    return {
      items,
      nextCursor:
        rows.length > limit
          ? { count: items.at(-1).count, userId: items.at(-1).userId }
          : null,
    };
  }

  history({ before = null, limit = 50, userId = null } = {}) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (userId !== null && !snowflake(userId)) ||
      (before !== null && (!Number.isSafeInteger(before) || before < 1))
    )
      fail('INVALID_CURSOR');
    const rows = this.db
      .prepare(
        `SELECT * FROM xp_sanction_events WHERE guild_id=?
      ${userId === null ? '' : "AND user_id=? AND kind IN ('warn','deduct')"}
      ${before === null ? '' : 'AND id<?'} ORDER BY id DESC LIMIT ?`,
      )
      .all(
        this.e.guildId,
        ...(userId === null ? [] : [userId]),
        ...(before === null ? [] : [before]),
        limit + 1,
      );
    return {
      items: rows.slice(0, limit).map(shape),
      nextCursor: rows.length > limit ? rows[limit - 1].id : null,
    };
  }

  retry(actor, id) {
    this.e.allowed(actor, 'sanctions.manage');
    if (!Number.isSafeInteger(id) || id < 1) fail('INVALID_ACTION');
    const event = this.event(id);
    if (!event || event.state !== 'failed') fail('SANCTION_RETRY_INVALID');
    this.db
      .prepare(
        "UPDATE xp_sanction_events SET state='pending',error_code=NULL WHERE guild_id=? AND id=?",
      )
      .run(this.e.guildId, id);
    return { queued: true };
  }
}
