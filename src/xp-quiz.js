import {
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  escapeMarkdown,
} from 'discord.js';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { assertXpDiscordEpoch } from './xp-data-epoch.js';
import { enqueueLevelRoles } from './xp-level-roles.js';
import { captureXpLogMessage } from './xp-logs.js';
import { validEmbedUrl } from './xp-managed-embeds.js';
import { SANTA_REWARD_XP, SANTA_REWARD_ROLE_ID } from './xp-santa.js';
import { SANTA_REPLAY_RETENTION_MS } from './xp-santa-replay.js';
import { XpApiError } from './xp-api-errors.js';

export function hasCompletedQuiz(store, guildId, userId) {
  return Boolean(
    store.database
      .prepare(
        `SELECT EXISTS(SELECT 1 FROM xp_quiz_progress
     WHERE guild_id=? AND user_id=? AND completed=1) AS completed`,
      )
      .get(guildId, userId).completed,
  );
}

function historyDate(value) {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  )
    throw new XpApiError('INVALID_REQUEST');
  const timestamp = Date.parse(value);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !==
      value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z')
  )
    throw new XpApiError('INVALID_REQUEST');
  return timestamp;
}

export const QUIZ_LIMITS = Object.freeze({
  questions: 20,
  prompt: 500,
  answer: 100,
  hint: 300,
  imageUrl: 2048,
  ending: 4096,
  hintSeconds: 120,
  rewardXp: 1000000,
  roles: 5,
  bytes: 24000,
});
export function quizCommand() {
  return new SlashCommandBuilder()
    .setName(XP_KO.quiz.command)
    .setDescription(XP_KO.quiz.description)
    .toJSON();
}
const sessionMs = 30 * 60000;
const cooldownMs = 60000;
const questionAttempts = 3;
const normalize = (value) =>
  value
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('ko-KR');
const text = (value, max, empty = false) =>
  typeof value === 'string' &&
  value === value.trim() &&
  (empty || value.length > 0) &&
  value.length <= max;
const validImage = (value) =>
  !Object.hasOwn(value, 'imageUrl') ||
  (text(value.imageUrl, QUIZ_LIMITS.imageUrl) && validEmbedUrl(value.imageUrl));

export function validQuizSettings(value) {
  return (
    typeof value.enabled === 'boolean' &&
    (!Object.hasOwn(value, 'showEndingForCompleted') ||
      typeof value.showEndingForCompleted === 'boolean') &&
    Number.isSafeInteger(value.hintLimit) &&
    value.hintLimit >= 0 &&
    value.hintLimit <= QUIZ_LIMITS.questions &&
    Number.isSafeInteger(value.hintDurationSeconds) &&
    value.hintDurationSeconds >= 1 &&
    value.hintDurationSeconds <= QUIZ_LIMITS.hintSeconds &&
    Number.isSafeInteger(value.rewardXp) &&
    value.rewardXp >= 0 &&
    value.rewardXp <= QUIZ_LIMITS.rewardXp &&
    Array.isArray(value.rewardRoleIds) &&
    value.rewardRoleIds.length <= QUIZ_LIMITS.roles &&
    new Set(value.rewardRoleIds).size === value.rewardRoleIds.length &&
    value.rewardRoleIds.every(
      (id) => typeof id === 'string' && /^\d{17,20}$/.test(id),
    ) &&
    (!Object.hasOwn(value, 'ending') ||
      (value.ending &&
        Object.keys(value.ending)
          .filter((key) => key !== 'imageUrl')
          .join(',') === 'content' &&
        text(value.ending.content, QUIZ_LIMITS.ending, true) &&
        validImage(value.ending) &&
        Boolean(value.ending.content || value.ending.imageUrl))) &&
    Array.isArray(value.questions) &&
    value.questions.length <= QUIZ_LIMITS.questions &&
    (!value.enabled || value.questions.length > 0) &&
    value.questions.every(
      (question) =>
        question &&
        Object.keys(question)
          .filter((key) => key !== 'imageUrl')
          .sort()
          .join(',') === 'answer,hint,prompt' &&
        text(question.prompt, QUIZ_LIMITS.prompt) &&
        text(question.answer, QUIZ_LIMITS.answer) &&
        text(question.hint, QUIZ_LIMITS.hint, true) &&
        validImage(question),
    ) &&
    Buffer.byteLength(JSON.stringify(value)) <= QUIZ_LIMITS.bytes
  );
}

export function quizRewardRoleIds(store, guildId, userId = null) {
  const rows = store.database
    .prepare(
      `SELECT role_ids_json FROM xp_quiz_rewards WHERE guild_id=?${userId === null ? '' : ' AND user_id=?'}`,
    )
    .all(...(userId === null ? [guildId] : [guildId, userId]));
  return [
    ...new Set([
      ...(userId === null
        ? store.settings(guildId, 'quiz').value.rewardRoleIds
        : []),
      ...rows.flatMap((row) => JSON.parse(row.role_ids_json)),
    ]),
  ];
}

export function pendingQuizRewardRoleIds(store, guildId, userId) {
  const row = store.database
    .prepare(
      'SELECT pending_role_ids_json FROM xp_quiz_rewards WHERE guild_id=? AND user_id=?',
    )
    .get(guildId, userId);
  return row ? JSON.parse(row.pending_role_ids_json) : [];
}

export function completeQuizRoleDelivery(store, guildId, userId, roleId) {
  store.transaction(() => {
    const pending = pendingQuizRewardRoleIds(store, guildId, userId);
    if (!pending.includes(roleId)) return;
    store.database
      .prepare(
        'UPDATE xp_quiz_rewards SET pending_role_ids_json=? WHERE guild_id=? AND user_id=?',
      )
      .run(
        JSON.stringify(pending.filter((id) => id !== roleId)),
        guildId,
        userId,
      );
  });
}

export function quizSettingsAudit(value) {
  return {
    enabled: value.enabled,
    questionCount: value.questions.length,
    hintLimit: value.hintLimit,
    hintDurationSeconds: value.hintDurationSeconds,
    rewardXp: value.rewardXp,
    rewardRoleIds: value.rewardRoleIds,
  };
}

export function sealQuizToken(token, secret) {
  if (!secret || !token) throw new XpError('QUIZ_UNAVAILABLE');
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    createHash('sha256').update(secret).digest(),
    iv,
  );
  const encrypted = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
    'base64url',
  );
}

export function openQuizToken(value, secret) {
  const bytes = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    createHash('sha256').update(secret).digest(),
    bytes.subarray(0, 12),
  );
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([
    decipher.update(bytes.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}

export function quizHintReply(hint, now) {
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(0xe9b24c)
        .setTitle(XP_KO.quiz.hintTitle)
        .setDescription(hint.content)
        .setFooter({
          text: XP_KO.quiz.hintCountdown(
            Math.max(0, Math.ceil((hint.expires_at - now) / 1000)),
          ),
        })
        .toJSON(),
    ],
    allowedMentions: { parse: [] },
  };
}

function quizEndingReply(ending = { content: XP_KO.quiz.endingDefault }) {
  const embed = new EmbedBuilder().setColor(0x49dccf);
  if (ending.content) embed.setDescription(ending.content);
  if (ending.imageUrl) embed.setImage(ending.imageUrl);
  return {
    embeds: [embed.toJSON()],
    components: [],
    allowedMentions: { parse: [] },
  };
}

export function quizReply(session) {
  const snapshot = JSON.parse(session.snapshot_json);
  const hints = JSON.parse(session.hinted_json);
  const completed = session.state === 'completed';
  const wrongAttempts = session.wrong_attempts ?? 0;
  const embed = new EmbedBuilder().setColor(0x49dccf);
  if (session.reward_state === 'failed') {
    embed.setDescription(XP_KO.quiz.failed);
  } else if (completed) {
    return quizEndingReply(snapshot.ending);
  } else {
    const question = snapshot.questions[session.position];
    embed
      .setDescription(
        [
          question.prompt,
          ...(wrongAttempts
            ? [XP_KO.quiz.retry(questionAttempts - wrongAttempts)]
            : []),
        ].join('\n\n'),
      )
      .setFooter({
        text: XP_KO.quiz.remainingHints(
          Math.max(0, snapshot.hintLimit - hints.length),
        ),
      });
    if (question.imageUrl) embed.setImage(question.imageUrl);
  }
  const components = completed
    ? []
    : [
        new ActionRowBuilder()
          .addComponents(
            new ButtonBuilder()
              .setCustomId(
                `xq:hint:${session.id}:${session.position}:${wrongAttempts}`,
              )
              .setLabel(
                XP_KO.quiz.hintButton(
                  Math.max(0, snapshot.hintLimit - hints.length),
                ),
              )
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(
                hints.includes(session.position) ||
                  hints.length >= snapshot.hintLimit ||
                  !snapshot.questions[session.position].hint,
              ),
            new ButtonBuilder()
              .setCustomId(
                `xq:answer:${session.id}:${session.position}:${wrongAttempts}`,
              )
              .setLabel(XP_KO.quiz.answerButton)
              .setStyle(ButtonStyle.Primary),
          )
          .toJSON(),
      ];
  return {
    embeds: [embed.toJSON()],
    components,
    allowedMentions: { parse: [] },
  };
}

export function isQuizInteraction(interaction) {
  return (
    (interaction.isChatInputCommand() &&
      interaction.commandName === XP_KO.quiz.command) ||
    (interaction.customId?.startsWith('xq:') &&
      (interaction.isButton?.() || interaction.isModalSubmit?.()))
  );
}

export class XpQuiz {
  constructor(economy) {
    this.economy = economy;
    this.store = economy.store;
    this.db = economy.db;
    this.guildId = economy.guildId;
    this.users = new Set();
    this.commandRevision = 0;
    this.syncedCommandRevision = 0;
    this.commandEnabled = null;
    this.commandRetryAt = 0;
  }

  requestCommandSync() {
    this.commandRevision += 1;
    this.commandRetryAt = 0;
  }

  async syncCommand() {
    if (
      this.commandRevision === this.syncedCommandRevision ||
      this.economy.clock() < this.commandRetryAt
    )
      return;
    const revision = this.commandRevision;
    const enabled = this.store.settings(this.guildId, 'quiz').value.enabled;
    try {
      if (enabled !== this.commandEnabled) {
        await this.economy.discord.syncQuizCommand(enabled);
        this.commandEnabled = enabled;
      }
      this.syncedCommandRevision = revision;
    } catch (error) {
      recordXpDiagnostic(
        this.store,
        this.guildId,
        { source: 'quiz', code: 'QUIZ_COMMAND_SYNC_FAILED', level: 'warning' },
        error,
      );
      if (revision === this.commandRevision) {
        const delay = Number.isFinite(error.retryAfter)
          ? Math.min(86400000, Math.max(30000, Math.ceil(error.retryAfter)))
          : 30000;
        this.commandRetryAt = this.economy.clock() + delay;
      }
    }
  }

  settings() {
    const config = this.store.settings(this.guildId, 'quiz');
    if (!config.value.enabled || !config.value.questions.length)
      throw new XpError('QUIZ_DISABLED');
    if (this.store.botStatus(this.guildId).paused)
      throw new XpError('UNAVAILABLE');
    return config;
  }

  rewards({
    before = null,
    limit = 50,
    kind = null,
    q = '',
    from = null,
    to = null,
    rewarded = null,
  } = {}) {
    if (
      (kind !== null && !['quiz', 'santa'].includes(kind)) ||
      (rewarded !== null && !['yes', 'no'].includes(rewarded)) ||
      typeof q !== 'string' ||
      q.length > 200 ||
      [...q].some((character) => character.charCodeAt(0) < 32)
    )
      throw new XpApiError('INVALID_REQUEST');
    const start = historyDate(from);
    const end = historyDate(to);
    if (start !== null && end !== null && start > end)
      throw new XpApiError('INVALID_REQUEST');
    const filters = [];
    const params = [];
    if (before !== null) {
      filters.push(
        '(r.createdAt,r.id) < (SELECT createdAt,id FROM rewards WHERE id=?)',
      );
      params.push(before);
    }
    if (kind !== null) {
      filters.push('r.kind=?');
      params.push(kind);
    }
    if (q.trim()) {
      filters.push(
        "(instr(lower(r.userId),lower(?)) OR instr(lower(COALESCE(n.display_name,'')),lower(?)))",
      );
      params.push(q.trim(), q.trim());
    }
    if (start !== null) {
      filters.push('r.createdAt>=?');
      params.push(start);
    }
    if (end !== null) {
      filters.push('r.createdAt<=?');
      params.push(end);
    }
    if (rewarded !== null)
      filters.push(
        rewarded === 'yes'
          ? '(r.amountXp>0 OR json_array_length(r.roleIdsJson)>0)'
          : '(r.amountXp=0 AND json_array_length(r.roleIdsJson)=0)',
      );
    // Even quiz IDs and odd Santa IDs keep the shared cursor unique.
    const rows = this.db
      .prepare(
        `WITH rewards AS (
          SELECT c.id*2 AS id,c.user_id AS userId,c.xp AS amountXp,
            c.role_ids_json AS roleIdsJson,c.completed_at AS createdAt,'quiz' AS kind,
            COALESCE(p.attempts,0) AS attempts,NULL AS replayId,NULL AS replayExpiresAt
          FROM xp_quiz_completions c LEFT JOIN xp_quiz_progress p
            USING(guild_id,user_id) WHERE c.guild_id=?
          UNION ALL
          SELECT s.rowid*2+1 AS id,s.user_id AS userId,? AS amountXp,
            ? AS roleIdsJson,s.awarded_at AS createdAt,'santa' AS kind,
            COALESCE(a.count,0) AS attempts,r.id AS replayId,r.expires_at AS replayExpiresAt
          FROM xp_santa_rewards s LEFT JOIN xp_santa_attempts a
            USING(guild_id,user_id) LEFT JOIN xp_santa_bests b
            USING(guild_id,user_id) LEFT JOIN xp_santa_replays r
            ON r.id=(SELECT id FROM xp_santa_replays INDEXED BY xp_santa_replay_expiry
              WHERE guild_id=s.guild_id AND user_id=s.user_id
                AND elapsed_ms=b.elapsed_ms AND created_at=b.achieved_at
                AND expires_at=b.achieved_at+?
              ORDER BY rowid LIMIT 1) WHERE s.guild_id=?
        )
        SELECT r.* FROM rewards r LEFT JOIN xp_member_names n
          ON n.guild_id=? AND n.user_id=r.userId
        ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
        ORDER BY r.createdAt DESC,r.id DESC LIMIT ?`,
      )
      .all(
        this.guildId,
        SANTA_REWARD_XP,
        JSON.stringify([SANTA_REWARD_ROLE_ID]),
        SANTA_REPLAY_RETENTION_MS,
        this.guildId,
        this.guildId,
        ...params,
        limit + 1,
      );
    const items = rows
      .slice(0, limit)
      .map(({ roleIdsJson, replayId, replayExpiresAt, ...row }) => ({
        ...row,
        ...(row.kind === 'santa' ? { replayId, replayExpiresAt } : {}),
        rewardRoleIds: JSON.parse(roleIdsJson),
      }));
    return { items, nextCursor: rows.length > limit ? items.at(-1).id : null };
  }

  get(id, userId, position = null, messageId = null, attempt = null) {
    const row = this.db
      .prepare(
        'SELECT * FROM xp_quiz_sessions WHERE guild_id=? AND id=? AND user_id=?',
      )
      .get(this.guildId, id, userId);
    if (
      !row ||
      row.state !== 'active' ||
      row.expires_at <= this.economy.clock() ||
      row.generation !== this.store.member(this.guildId, userId)?.generation ||
      (position !== null && row.position !== position) ||
      (attempt !== null && row.wrong_attempts !== attempt) ||
      (messageId && row.message_id && row.message_id !== messageId)
    )
      throw new XpError('QUIZ_STALE');
    if (row.settings_version !== this.settings().version)
      throw new XpError('QUIZ_CHANGED');
    return row;
  }

  assertCooldown(userId, requestId) {
    const last = this.db
      .prepare(
        `SELECT created_at,request_id FROM xp_quiz_sessions
         WHERE guild_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(this.guildId, userId);
    if (!last || last.request_id === requestId) return;
    const retryAfter = last.created_at + cooldownMs - this.economy.clock();
    if (retryAfter > 0)
      throw Object.assign(new XpError('QUIZ_COOLDOWN'), { retryAfter });
  }

  start(userId, requestId) {
    const config = this.settings();
    return this.store.transaction(() => {
      const replay = this.db
        .prepare(
          'SELECT * FROM xp_quiz_sessions WHERE guild_id=? AND request_id=? AND user_id=?',
        )
        .get(this.guildId, requestId, userId);
      if (replay) return replay;
      const member = this.store.member(this.guildId, userId);
      if (!member?.active) throw new XpError('INVALID_MEMBER');
      this.assertCooldown(userId, requestId);
      const now = this.economy.clock();
      this.db
        .prepare(
          'DELETE FROM xp_quiz_sessions WHERE guild_id=? AND expires_at<?',
        )
        .run(this.guildId, now - 86400000);
      this.db
        .prepare(
          "UPDATE xp_quiz_sessions SET state='cancelled' WHERE guild_id=? AND user_id=? AND state='active'",
        )
        .run(this.guildId, userId);
      const id = randomBytes(16).toString('hex');
      this.db
        .prepare(
          `INSERT INTO xp_quiz_sessions
        (id,guild_id,user_id,request_id,generation,settings_version,snapshot_json,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          this.guildId,
          userId,
          requestId,
          member.generation,
          config.version,
          JSON.stringify(config.value),
          now + sessionMs,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO xp_quiz_progress(guild_id,user_id,attempts) VALUES(?,?,1)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET attempts=attempts+1`,
        )
        .run(this.guildId, userId);
      return this.get(id, userId);
    });
  }

  submit(id, userId, position, answer, messageId = null, attempt = null) {
    if (
      typeof answer !== 'string' ||
      answer.length > QUIZ_LIMITS.answer ||
      !answer.trim()
    )
      throw new XpError('QUIZ_ANSWER');
    return this.store.transaction(() => {
      const session = this.get(id, userId, position, messageId, attempt);
      const config = JSON.parse(session.snapshot_json);
      if (normalize(answer) !== normalize(config.questions[position].answer)) {
        const wrongAttempts = session.wrong_attempts + 1;
        const failed = wrongAttempts >= questionAttempts;
        this.db
          .prepare(
            'UPDATE xp_quiz_sessions SET wrong_attempts=?,state=?,reward_state=? WHERE id=?',
          )
          .run(
            wrongAttempts,
            failed ? 'completed' : 'active',
            failed ? 'failed' : null,
            id,
          );
        return this.db
          .prepare('SELECT * FROM xp_quiz_sessions WHERE id=?')
          .get(id);
      }
      const correct = session.correct + 1;
      const done = position + 1 === config.questions.length;
      let rewardState = done ? 'not-earned' : null;
      if (done && correct === config.questions.length) {
        let grantedXp = 0;
        let grantedRoleIds = [];
        rewardState = 'none';
        if (config.rewardXp > 0 || config.rewardRoleIds.length) {
          this.economy.assertGameIdle(userId);
          const inserted = this.db
            .prepare(
              `INSERT INTO xp_quiz_rewards(guild_id,user_id,xp,role_ids_json,awarded_at,pending_role_ids_json)
            VALUES(?,?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO NOTHING`,
            )
            .run(
              this.guildId,
              userId,
              config.rewardXp,
              JSON.stringify(config.rewardRoleIds),
              this.economy.clock(),
              JSON.stringify(config.rewardRoleIds),
            );
          rewardState = inserted.changes ? 'awarded' : 'already';
          if (inserted.changes) {
            grantedXp = config.rewardXp;
            grantedRoleIds = config.rewardRoleIds;
            if (config.rewardXp)
              this.store.applyXp(this.guildId, userId, config.rewardXp * 1000, {
                key: 'quiz:completion',
                kind: 'quiz_reward',
                timestamp: this.economy.clock(),
              });
            if (config.rewardRoleIds.length)
              enqueueLevelRoles(
                this.store,
                this.guildId,
                userId,
                this.economy.clock(),
                config.rewardRoleIds,
              );
            this.db
              .prepare(
                "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES(?,?,'quiz.reward',?,?)",
              )
              .run(
                this.guildId,
                userId,
                JSON.stringify({
                  amountXp: config.rewardXp,
                  roleIds: config.rewardRoleIds,
                }),
                this.economy.clock(),
              );
          }
        }
        const now = this.economy.clock();
        this.db
          .prepare(
            `INSERT INTO xp_quiz_completions
          (guild_id,user_id,session_id,xp,role_ids_json,completed_at)
          VALUES(?,?,?,?,?,?)`,
          )
          .run(
            this.guildId,
            userId,
            id,
            grantedXp,
            JSON.stringify(grantedRoleIds),
            now,
          );
        this.db
          .prepare(
            `INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)
          ON CONFLICT(guild_id,user_id) DO UPDATE SET completed=1 WHERE completed=0`,
          )
          .run(this.guildId, userId);
        const progress = this.db
          .prepare(
            'SELECT attempts FROM xp_quiz_progress WHERE guild_id=? AND user_id=?',
          )
          .get(this.guildId, userId);
        this.economy.logs.enqueue(
          'quiz',
          `quiz-complete:${id}`,
          'quizCompleted',
          {
            userId,
            attempts: progress.attempts,
            amountXp: grantedXp,
            rewardRoleIds: grantedRoleIds.length ? grantedRoleIds : null,
            reason: grantedRoleIds.length ? 'QUIZ_ROLE_QUEUED' : null,
          },
        );
      }
      this.db
        .prepare(
          'UPDATE xp_quiz_sessions SET position=?,correct=?,state=?,reward_state=?,wrong_attempts=0 WHERE id=?',
        )
        .run(
          position + 1,
          correct,
          done ? 'completed' : 'active',
          rewardState,
          id,
        );
      return this.db
        .prepare('SELECT * FROM xp_quiz_sessions WHERE id=?')
        .get(id);
    });
  }

  useHint(id, userId, position, interaction, attempt = null) {
    const token = this.economy.discord.sealQuizToken(interaction.token);
    return this.store.transaction(() => {
      const session = this.get(
        id,
        userId,
        position,
        interaction.message?.id,
        attempt,
      );
      const config = JSON.parse(session.snapshot_json);
      const used = JSON.parse(session.hinted_json);
      if (used.includes(position)) throw new XpError('QUIZ_HINT_USED');
      if (used.length >= config.hintLimit) throw new XpError('QUIZ_HINT_LIMIT');
      const hint = config.questions[position].hint;
      if (!hint) throw new XpError('QUIZ_NO_HINT');
      used.push(position);
      const now = this.economy.clock();
      this.db
        .prepare('UPDATE xp_quiz_sessions SET hinted_json=? WHERE id=?')
        .run(JSON.stringify(used), id);
      this.db
        .prepare(
          `INSERT INTO xp_quiz_hints(id,guild_id,application_id,token_cipher,content,expires_at,token_expires_at,next_attempt_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          interaction.id,
          this.guildId,
          interaction.applicationId,
          token,
          hint,
          now + config.hintDurationSeconds * 1000,
          now + 14 * 60000,
          now + 1000,
          now,
        );
      return this.db
        .prepare('SELECT * FROM xp_quiz_hints WHERE id=?')
        .get(interaction.id);
    });
  }

  async tick() {
    const now = this.economy.clock();
    const rows = this.db
      .prepare(
        'SELECT * FROM xp_quiz_hints WHERE guild_id=? AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 5',
      )
      .all(this.guildId, now);
    await Promise.all([
      this.syncCommand(),
      ...rows.map(async (row) => {
        try {
          if (now >= row.token_expires_at)
            throw new XpError('QUIZ_HINT_EXPIRED');
          if (!row.message_id) {
            this.db
              .prepare('UPDATE xp_quiz_hints SET next_attempt_at=? WHERE id=?')
              .run(row.token_expires_at, row.id);
            return;
          }
          const deleting = now >= row.expires_at;
          await this.economy.discord.quizHintMessage(
            deleting ? 'delete' : 'edit',
            row,
            deleting ? null : quizHintReply(row, now),
          );
          if (deleting)
            this.db.prepare('DELETE FROM xp_quiz_hints WHERE id=?').run(row.id);
          else
            this.db
              .prepare('UPDATE xp_quiz_hints SET next_attempt_at=? WHERE id=?')
              .run(this.economy.clock() + 1000, row.id);
        } catch (error) {
          recordXpDiagnostic(
            this.store,
            this.guildId,
            {
              source: 'quiz',
              code: 'QUIZ_HINT_UPDATE_FAILED',
              level: 'warning',
            },
            error,
          );
          if (
            [10008, 10015, 50027].includes(error.code) ||
            error.code === 'QUIZ_HINT_EXPIRED'
          )
            this.db.prepare('DELETE FROM xp_quiz_hints WHERE id=?').run(row.id);
          else
            this.db
              .prepare('UPDATE xp_quiz_hints SET next_attempt_at=? WHERE id=?')
              .run(this.economy.clock() + 5000, row.id);
        }
      }),
    ]);
  }

  async handle(interaction, tracker, isStopping) {
    const receivedAt = Date.now();
    const submit = interaction.isModalSubmit?.();
    const hintButton =
      interaction.isButton?.() && interaction.customId.startsWith('xq:hint:');
    let locked = false;
    try {
      if (submit || hintButton) await interaction.deferUpdate();
      if (
        isStopping() ||
        !tracker.active ||
        interaction.guildId !== this.guildId
      )
        throw new XpError('UNAVAILABLE');
      if (this.users.has(interaction.user.id)) throw new XpError('QUIZ_BUSY');
      this.users.add(interaction.user.id);
      locked = true;
      assertXpDiscordEpoch(this.db, this.guildId, interaction);
      const config = this.settings();
      if (interaction.isChatInputCommand()) {
        if (
          !config.value.showEndingForCompleted ||
          !hasCompletedQuiz(this.store, this.guildId, interaction.user.id)
        )
          this.assertCooldown(interaction.user.id, interaction.id);
        await interaction.deferReply();
        await this.economy.trusted(interaction.user.id);
        const current = this.settings();
        if (
          current.value.showEndingForCompleted &&
          hasCompletedQuiz(this.store, this.guildId, interaction.user.id)
        ) {
          captureXpLogMessage(
            await interaction.editReply(quizEndingReply(current.value.ending)),
          );
          return;
        }
        const session = this.start(interaction.user.id, interaction.id);
        const message = await interaction.editReply(quizReply(session));
        captureXpLogMessage(message);
        this.db
          .prepare('UPDATE xp_quiz_sessions SET message_id=? WHERE id=?')
          .run(message.id, session.id);
        return;
      }
      const match =
        /^xq:(answer|submit|hint):([a-f0-9]{32}):(0|[1-9]\d?)(?::([0-2]))?$/.exec(
          interaction.customId,
        );
      if (
        !match ||
        (submit
          ? match[1] !== 'submit'
          : !interaction.isButton?.() || match[1] === 'submit')
      )
        throw new XpError('QUIZ_STALE');
      const [, action, id, index] = match;
      const position = Number(index);
      const attempt = Number(match[4] ?? 0);
      const session = this.get(
        id,
        interaction.user.id,
        position,
        interaction.message?.id,
        attempt,
      );
      if (action === 'answer') {
        const question = JSON.parse(session.snapshot_json).questions[position];
        await interaction.showModal({
          custom_id: `xq:submit:${id}:${position}:${attempt}`,
          title: XP_KO.quiz.modalTitle,
          components: [
            { type: 10, content: escapeMarkdown(question.prompt) },
            {
              type: 18,
              label: XP_KO.quiz.answerLabel,
              component: {
                type: 4,
                custom_id: 'answer',
                style: 1,
                required: true,
                min_length: 1,
                max_length: QUIZ_LIMITS.answer,
              },
            },
          ],
        });
        return;
      }
      await this.economy.trusted(interaction.user.id);
      if (action === 'submit') {
        const next = this.submit(
          id,
          interaction.user.id,
          position,
          interaction.fields.getTextInputValue('answer'),
          interaction.message?.id,
          attempt,
        );
        captureXpLogMessage(await interaction.editReply(quizReply(next)));
      } else {
        const hint = this.useHint(
          id,
          interaction.user.id,
          position,
          interaction,
          attempt,
        );
        const message = await interaction.followUp(
          quizHintReply(hint, this.economy.clock()),
        );
        this.db
          .prepare(
            'UPDATE xp_quiz_hints SET message_id=?,next_attempt_at=?,expires_at=? WHERE id=?',
          )
          .run(
            message.id,
            this.economy.clock() + 1000,
            this.economy.clock() + hint.expires_at - hint.created_at,
            hint.id,
          );
        await interaction.editReply(
          quizReply(
            this.get(
              id,
              interaction.user.id,
              position,
              interaction.message?.id,
            ),
          ),
        );
      }
    } catch (error) {
      const primary = recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'quiz',
          code: 'QUIZ_INTERACTION_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          actorId: interaction.user.id,
          interactionId: interaction.id,
          receivedAt,
          elapsedMs: Date.now() - receivedAt,
          interactionAgeMs: Number.isFinite(interaction.createdTimestamp)
            ? Date.now() - interaction.createdTimestamp
            : undefined,
        },
        error,
      );
      const response = {
        content:
          error instanceof XpError
            ? error.code === 'QUIZ_COOLDOWN'
              ? XP_KO.quiz.cooldown(Math.ceil(error.retryAfter / 1000))
              : (XP_KO.errors[error.code] ?? XP_KO.commandFailure)
            : XP_KO.commandFailure,
        allowedMentions: { parse: [] },
      };
      try {
        if ((submit || hintButton) && interaction.deferred)
          await interaction.followUp({
            ...response,
            flags: MessageFlags.Ephemeral,
          });
        else if (interaction.deferred || interaction.replied)
          await interaction.editReply(response);
        else
          await interaction.reply({
            ...response,
            flags: MessageFlags.Ephemeral,
          });
      } catch (replyError) {
        recordXpDiagnostic(
          this.store,
          this.guildId,
          {
            source: 'quiz',
            code: 'ERROR_RESPONSE_FAILED',
            level: 'error',
            phase: 'error-reply',
            actorId: interaction.user.id,
            interactionId: interaction.id,
            relatedAuditId: primary.id,
          },
          replyError,
        );
      }
    } finally {
      if (locked) this.users.delete(interaction.user.id);
    }
  }
}
