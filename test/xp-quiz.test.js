import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  XP_OWNER_ID,
  defaultXpSettings,
  validateXpSettings,
} from '../src/xp-settings.js';
import {
  XpQuiz,
  openQuizToken,
  sealQuizToken,
  quizReply,
  hasCompletedQuiz,
} from '../src/xp-quiz.js';
import { handleXpInteraction, xpCommands } from '../src/xp-bot.js';
import { createXpDiscord } from '../src/xp-discord.js';
import { enqueueLevelRoles } from '../src/xp-level-roles.js';
import { XpApi } from '../src/xp-api.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { SANTA_REWARD_ROLE_ID } from '../src/xp-santa.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const roleId = '333333333333333333';
const messageId = '444444444444444444';
const secret = 'private-test-bot-key';

describe('Persistent public quizzes', () => {
  let directory,
    store,
    economy,
    now,
    memberRoles,
    memberJoinedAt,
    hints,
    commandRequests;
  const roles = [
    {
      id: roleId,
      name: '보상',
      manageable: true,
      dangerous: false,
      managed: false,
    },
  ];
  const config = (count = 5) => ({
    enabled: true,
    hintLimit: 3,
    hintDurationSeconds: 10,
    rewardXp: 100,
    rewardRoleIds: [roleId],
    ending: { content: '퀴즈를 모두 완료했습니다!' },
    questions: Array.from({ length: count }, (_, index) => ({
      prompt: `문제 ${index + 1}`,
      answer: `답 ${index + 1}`,
      hint: `힌트 ${index + 1}`,
    })),
  });
  const configure = (patch) =>
    store.updateSettings(
      guildId,
      'quiz',
      patch,
      store.settings(guildId, 'quiz').version,
      { userId: XP_OWNER_ID, roleIds: [], roles },
      now,
    );
  const createEconomy = (targetGuildId = guildId) =>
    new XpEconomy(store, {
      guildId: targetGuildId,
      clock: () => now,
      discord: {
        syncQuizCommand: async (enabled) => {
          commandRequests.push(enabled);
        },
        member: async (id) => ({
          userId: id,
          bot: false,
          joinedAt: memberJoinedAt,
          nickname: null,
          displayName: 'Member',
          roleIds: memberRoles,
        }),
        roles: async () => roles,
        addRole: async (id, role, expected) => {
          expected.guard();
          memberRoles = [...memberRoles, role];
        },
        removeRole: async () =>
          assert.fail(
            'Earned quiz roles must not be revoked by settings edits.',
          ),
        sealQuizToken: (token) => sealQuizToken(token, secret),
        quizHintMessage: async (action, row, body) => {
          hints.push({ action, row, body });
        },
      },
    });
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'off-record-quiz-'));
    now = 1800000000000;
    store = new XpStore(join(directory, 'quiz.sqlite'));
    memberRoles = [];
    memberJoinedAt = 1;
    hints = [];
    commandRequests = [];
    store.activate(guildId, userId, now, 1);
    economy = createEconomy();
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const finish = (session, wrong = false) => {
    let result;
    const snapshot = JSON.parse(session.snapshot_json);
    if (wrong) {
      for (let attempt = 0; attempt < 3; attempt += 1)
        result = economy.quiz.submit(
          session.id,
          userId,
          0,
          '틀린 답',
          null,
          attempt,
        );
      return result;
    }
    for (let index = 0; index < snapshot.questions.length; index += 1)
      result = economy.quiz.submit(
        session.id,
        userId,
        index,
        snapshot.questions[index].answer,
      );
    return result;
  };
  const hint = (session, position, requestId) =>
    economy.quiz.useHint(session.id, userId, position, {
      id: requestId,
      applicationId: '555555555555555555',
      token: 'private-test-interaction-token',
    });

  const openQuiz = async (id, ownerId = userId) => {
    let response;
    const interaction = {
      id,
      guildId,
      user: { id: ownerId },
      commandName: '퀴즈',
      isChatInputCommand: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      deferReply: async () => {
        interaction.deferred = true;
      },
      editReply: async (body) => {
        response = body;
        return { id: messageId };
      },
      reply: async (body) => {
        response = body;
      },
    };
    await handleXpInteraction(
      interaction,
      store,
      { active: true },
      () => false,
      economy,
    );
    return response;
  };

  it('defaults repeat endings to off and validates optional booleans without rewriting legacy settings', () => {
    const value = config(1);
    configure(value);
    const before = store.database
      .prepare("SELECT * FROM xp_settings WHERE guild_id=? AND section='quiz'")
      .get(guildId);
    const legacy = { ...value };
    delete legacy.showEndingForCompleted;
    store.database
      .prepare(
        "UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section='quiz'",
      )
      .run(JSON.stringify(legacy), guildId);
    const stored = store.database
      .prepare("SELECT * FROM xp_settings WHERE guild_id=? AND section='quiz'")
      .get(guildId);
    assert.equal(defaultXpSettings('quiz').showEndingForCompleted, false);
    assert.equal(
      store.settings(guildId, 'quiz').value.showEndingForCompleted,
      false,
    );
    assert.equal(store.settings(guildId, 'quiz').version, before.version);
    assert.deepEqual(
      store.database
        .prepare(
          "SELECT * FROM xp_settings WHERE guild_id=? AND section='quiz'",
        )
        .get(guildId),
      stored,
    );
    for (const showEndingForCompleted of [true, false])
      assert.equal(
        validateXpSettings('quiz', { showEndingForCompleted }, legacy)
          .showEndingForCompleted,
        showEndingForCompleted,
      );
    for (const showEndingForCompleted of [null, 0, 'true', {}])
      assert.throws(
        () => validateXpSettings('quiz', { showEndingForCompleted }, legacy),
        { code: 'INVALID_SETTINGS' },
      );
  });

  it('shows the current ending to completed members even during cooldown and after restart without another attempt, reward or completion log', async () => {
    configure({ ...config(1), rewardXp: 0, rewardRoleIds: [] });
    finish(economy.quiz.start(userId, 'first-completion'));
    configure({
      showEndingForCompleted: true,
      ending: {
        content: '다시 오셨군요!',
        imageUrl: 'https://images.example.test/latest.png',
      },
    });
    const snapshot = () =>
      [
        'xp_quiz_sessions',
        'xp_quiz_progress',
        'xp_quiz_rewards',
        'xp_quiz_completions',
        'xp_log_deliveries',
        'xp_members',
        'xp_jobs',
      ].map((table) =>
        store.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      );
    const before = snapshot();
    let refreshes = 0;
    economy.trusted = async (id) => {
      assert.equal(id, userId);
      refreshes += 1;
    };
    for (const id of ['repeat', 'repeat', 'repeat-second']) {
      const body = await openQuiz(id);
      assert.equal(body.embeds[0].description, '다시 오셨군요!');
      assert.equal(
        body.embeds[0].image.url,
        'https://images.example.test/latest.png',
      );
      assert.equal(body.embeds[0].title, undefined);
      assert.equal(body.embeds[0].footer, undefined);
      assert.deepEqual(body.components, []);
      assert.deepEqual(body.allowedMentions, { parse: [] });
      assert.deepEqual(snapshot(), before);
    }
    assert.equal(refreshes, 3);
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    const body = await openQuiz('after-restart');
    assert.equal(body.embeds[0].description, '다시 오셨군요!');
    assert.equal(
      store.database.prepare('SELECT attempts FROM xp_quiz_progress').get()
        .attempts,
      1,
    );
    assert.equal(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_quiz_completions')
        .get().n,
      1,
    );
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_rewards').get()
        .n,
      0,
    );
  });

  it('starts quizzes normally when the switch is off or the member has no full completion in this guild', async () => {
    configure(config(2));
    finish(economy.quiz.start(userId, 'completed'));
    const blocked = await openQuiz('cooldown-still-applies');
    assert.equal(blocked.flags, MessageFlags.Ephemeral);
    assert.match(blocked.content, /1분에 한 번/);
    now += 60000;
    const repeated = await openQuiz('normal-repeat');
    assert.equal(repeated.embeds[0].description, '문제 1');
    assert.equal(repeated.components.length, 1);
    configure({ showEndingForCompleted: true });
    const active = store.database
      .prepare(
        "SELECT * FROM xp_quiz_sessions WHERE request_id='normal-repeat'",
      )
      .get();
    const xp = store.member(guildId, userId).xp_milli;
    const endingOnly = await openQuiz('ending-preserves-active');
    assert.equal(endingOnly.embeds[0].description, config().ending.content);
    assert.deepEqual(
      store.database
        .prepare('SELECT * FROM xp_quiz_sessions WHERE id=?')
        .get(active.id),
      active,
    );
    assert.equal(store.member(guildId, userId).xp_milli, xp);
    assert.equal(
      store.database
        .prepare(
          'SELECT attempts FROM xp_quiz_progress WHERE guild_id=? AND user_id=?',
        )
        .get(guildId, userId).attempts,
      2,
    );
    store.activate(guildId, XP_OWNER_ID, now, 1);
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run('999999999999999999', XP_OWNER_ID);
    const fresh = await openQuiz('other-guild-completion', XP_OWNER_ID);
    assert.equal(fresh.embeds[0].description, '문제 1');
    const session = store.database
      .prepare('SELECT * FROM xp_quiz_sessions WHERE request_id=?')
      .get('other-guild-completion');
    economy.quiz.submit(session.id, XP_OWNER_ID, 0, '답 1');
    for (let attempt = 0; attempt < 3; attempt += 1)
      economy.quiz.submit(session.id, XP_OWNER_ID, 1, '틀린 답', null, attempt);
    now += 60000;
    const afterFailure = await openQuiz('failed-is-not-completed', XP_OWNER_ID);
    assert.equal(afterFailure.embeds[0].description, '문제 1');
    assert.equal(hasCompletedQuiz(store, guildId, XP_OWNER_ID), false);
  });

  it('retains live membership and disabled-command checks and rechecks settings after member refresh', async () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'completed'));
    configure({ showEndingForCompleted: true });
    memberJoinedAt = 2;
    const denied = await openQuiz('stale-membership');
    assert.equal(denied.embeds, undefined);
    assert.equal(
      store.database.prepare('SELECT attempts FROM xp_quiz_progress').get()
        .attempts,
      1,
    );
    memberJoinedAt = 1;
    economy.trusted = async () => {
      configure({ showEndingForCompleted: false });
    };
    const changed = await openQuiz('disabled-during-refresh');
    assert.match(changed.content, /1분에 한 번/);
    assert.equal(changed.embeds, undefined);
    configure({ showEndingForCompleted: true });
    economy.trusted = async () => {
      configure({
        ending: {
          content: '',
          imageUrl: 'https://images.example.test/new.png',
        },
      });
    };
    const latest = await openQuiz('changed-during-refresh');
    assert.equal(latest.embeds[0].description, undefined);
    assert.equal(
      latest.embeds[0].image.url,
      'https://images.example.test/new.png',
    );
    configure({ enabled: false });
    const disabled = await openQuiz('command-disabled');
    assert.equal(disabled.flags, MessageFlags.Ephemeral);
    assert.equal(disabled.embeds, undefined);
    assert.equal(
      store.database.prepare('SELECT attempts FROM xp_quiz_progress').get()
        .attempts,
      1,
    );
  });

  it('preserves active attempts on rejected starts and expires the one-minute cooldown at the exact boundary across restarts', async () => {
    configure(config(1));
    const first = economy.quiz.start(userId, 'cooldown-first');
    assert.equal(economy.quiz.start(userId, 'cooldown-first').id, first.id);
    for (const elapsed of [0, 59000, 59999]) {
      now = first.created_at + elapsed;
      assert.throws(() => economy.quiz.start(userId, `blocked-${elapsed}`), {
        code: 'QUIZ_COOLDOWN',
        retryAfter: 60000 - elapsed,
      });
      assert.deepEqual(economy.quiz.get(first.id, userId), first);
      assert.equal(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_quiz_sessions')
          .get().n,
        1,
      );
    }
    finish(first);
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    assert.throws(() => economy.quiz.start(userId, 'restart-blocked'), {
      code: 'QUIZ_COOLDOWN',
      retryAfter: 1,
    });
    now += 1;
    const next = economy.quiz.start(userId, 'cooldown-next');
    assert.notEqual(next.id, first.id);
    assert.equal(next.created_at - first.created_at, 60000);
    assert.equal(finish(next).reward_state, 'already');
  });

  it('isolates cooldowns by guild/member and does not reset them on settings edits or leave/rejoin', async () => {
    configure(config(1));
    economy.quiz.start(userId, 'scoped-first');
    store.activate(guildId, XP_OWNER_ID, now, 1);
    assert.ok(economy.quiz.start(XP_OWNER_ID, 'other-member'));
    const otherGuild = '999999999999999999';
    store.activate(otherGuild, userId, now, 1);
    store.updateSettings(
      otherGuild,
      'quiz',
      config(1),
      0,
      { userId: XP_OWNER_ID, roleIds: [], roles },
      now,
    );
    const other = createEconomy(otherGuild);
    try {
      assert.ok(other.quiz.start(userId, 'other-guild'));
    } finally {
      await other.close();
    }
    configure({ hintLimit: 2 });
    store.leave(guildId, userId, now);
    store.activate(guildId, userId, now, 2);
    assert.throws(() => economy.quiz.start(userId, 'rejoined-too-soon'), {
      code: 'QUIZ_COOLDOWN',
      retryAfter: 60000,
    });
  });

  it('migrates schema 20 with an indexed start lookup without changing quiz records, settings or balances', () => {
    configure(config(1));
    economy.quiz.start(userId, 'before-index-upgrade');
    const snapshot = () =>
      ['xp_quiz_sessions', 'xp_members', 'xp_settings'].map((table) =>
        store.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      );
    const before = snapshot();
    store.database.exec('DROP INDEX xp_quiz_started; PRAGMA user_version=20;');
    migrateXpDatabase(store.database);
    assert.deepEqual(snapshot(), before);
    const plan = store.database
      .prepare(
        'EXPLAIN QUERY PLAN SELECT created_at,request_id FROM xp_quiz_sessions WHERE guild_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1',
      )
      .all(guildId, userId);
    assert.ok(
      plan.some((row) => row.detail.includes('USING INDEX xp_quiz_started')),
    );
    assert.ok(!plan.some((row) => row.detail.includes('TEMP B-TREE')));
    assert.throws(() => economy.quiz.start(userId, 'after-index-upgrade'), {
      code: 'QUIZ_COOLDOWN',
    });
  });

  it('validates controls and hides correct answers from quiz messages and configuration audit records', () => {
    const value = config();
    configure(value);
    for (const patch of [
      { hintLimit: -1 },
      { hintDurationSeconds: 121 },
      { rewardXp: 0.1 },
      { questions: [] },
      { rewardRoleIds: [roleId, roleId] },
      { ending: null },
      { ending: { content: '' } },
      { ending: { content: 'x'.repeat(4097) } },
      { ending: { content: '엔딩', imageUrl: 'javascript:alert(1)' } },
      { ending: { content: '엔딩', title: 'unsupported' } },
    ])
      assert.throws(() => validateXpSettings('quiz', patch, value), {
        code: 'INVALID_SETTINGS',
      });
    const session = economy.quiz.start(userId, 'start');
    const payload = JSON.stringify(quizReply(session));
    assert.ok(payload.includes('문제 1'));
    assert.ok(!payload.includes('답 1'));
    assert.ok(!payload.includes('힌트 1'));
    const audit = store.database
      .prepare(
        "SELECT details_json FROM xp_audit WHERE action='settings' ORDER BY id DESC LIMIT 1",
      )
      .get().details_json;
    assert.ok(!audit.includes('답 1'));
    assert.ok(!audit.includes('문제 1'));
    assert.ok(!audit.includes('힌트 1'));
    assert.ok(!xpCommands().some((command) => command.name === '퀴즈'));
    assert.ok(
      xpCommands({ quizEnabled: true }).some(
        (command) => command.name === '퀴즈',
      ),
    );
    assert.deepEqual(
      xpCommands({ quizEnabled: true }).filter(
        (command) => command.name !== '퀴즈',
      ),
      xpCommands(),
    );
  });

  it('accepts optional HTTP(S) question images and rejects unsafe URLs or an oversized combined configuration', () => {
    const value = config(1);
    const prefix = 'https://images.example.test/question.png?padding=';
    const boundary = prefix + 'a'.repeat(2048 - prefix.length);
    const withImage = (imageUrl) => ({
      questions: [{ ...value.questions[0], imageUrl }],
    });
    for (const imageUrl of [
      'http://images.example.test/question.png',
      'https://images.example.test/question.gif?width=800&format=webp',
      boundary,
    ]) {
      const saved = validateXpSettings('quiz', withImage(imageUrl), value);
      assert.equal(saved.questions[0].imageUrl, imageUrl);
    }
    for (const imageUrl of [
      '',
      ' ',
      null,
      123,
      {},
      'not an image URL',
      '//images.example.test/question.png',
      'javascript:alert(1)',
      'data:image/png;base64,aGVsbG8=',
      'file:///tmp/question.png',
      'attachment://question.png',
      'ftp://images.example.test/question.png',
      'https://user:password@images.example.test/question.png',
      'https://user@images.example.test/question.png',
      ' https://images.example.test/question.png',
      `${boundary}a`,
    ]) {
      assert.throws(
        () => validateXpSettings('quiz', withImage(imageUrl), value),
        {
          code: 'INVALID_SETTINGS',
        },
      );
    }
    assert.throws(
      () =>
        validateXpSettings(
          'quiz',
          {
            questions: [{ ...withImage(prefix).questions[0], unknown: true }],
          },
          value,
        ),
      { code: 'INVALID_SETTINGS' },
    );
    const oversized = {
      ...value,
      questions: Array.from({ length: 20 }, () => ({
        ...value.questions[0],
        imageUrl: prefix + 'a'.repeat(1200),
      })),
    };
    assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > 24000);
    assert.throws(() => validateXpSettings('quiz', oversized, value), {
      code: 'INVALID_SETTINGS',
    });
  });

  it('persists question images across restarts and replaces or clears them on each question and the result', async () => {
    const value = config(4);
    const first = 'https://images.example.test/first.png';
    const second = 'https://images.example.test/second.gif';
    value.questions[0].imageUrl = first;
    value.questions[1].imageUrl = second;
    value.questions[3].imageUrl = first;
    configure(value);
    let session = economy.quiz.start(userId, 'question-images');
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    assert.deepEqual(
      store.settings(guildId, 'quiz').value.questions,
      value.questions,
    );
    session = economy.quiz.get(session.id, userId);
    for (let position = 0; position < value.questions.length; position += 1) {
      const reply = quizReply(session);
      assert.equal(
        reply.embeds[0].image?.url,
        value.questions[position].imageUrl,
      );
      assert.equal(
        reply.embeds[0].description,
        value.questions[position].prompt,
      );
      assert.equal(reply.embeds[0].title, undefined);
      session = economy.quiz.submit(
        session.id,
        userId,
        position,
        value.questions[position].answer,
      );
    }
    const result = quizReply(session);
    assert.equal(result.embeds[0].title, undefined);
    assert.equal(result.embeds[0].description, value.ending.content);
    assert.equal(result.embeds[0].image, undefined);
    assert.equal(session.reward_state, 'awarded');
    assert.ok(
      !store.database
        .prepare(
          "SELECT details_json FROM xp_audit WHERE action='settings' ORDER BY id DESC LIMIT 1",
        )
        .get()
        .details_json.includes(first),
    );
  });

  it('retries each question twice, preserves counts across restarts and fails without rewards on the third wrong answer', async () => {
    const value = config(2);
    value.questions[0].imageUrl = 'https://images.example.test/question.png';
    configure(value);
    let session = economy.quiz.start(userId, 'question-retries');
    hint(session, 0, 'retry-hint');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      session = economy.quiz.submit(
        session.id,
        userId,
        0,
        '틀린 답',
        null,
        attempt,
      );
      assert.equal(session.position, 0);
      assert.equal(session.correct, 0);
      assert.equal(session.wrong_attempts, attempt + 1);
      const body = quizReply(session);
      assert.equal(
        body.embeds[0].description,
        `문제 1\n\n> 틀렸습니다. 다시 시도해보세요!\n> -# (남은 재도전 ${2 - attempt})`,
      );
      assert.equal(body.embeds[0].image.url, value.questions[0].imageUrl);
      assert.equal(body.components[0].components[0].disabled, true);
      assert.throws(
        () =>
          economy.quiz.submit(session.id, userId, 0, '틀린 답', null, attempt),
        {
          code: 'QUIZ_STALE',
        },
      );
    }
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    assert.equal(economy.quiz.get(session.id, userId).wrong_attempts, 2);
    session = economy.quiz.submit(session.id, userId, 0, '답 1', null, 2);
    assert.equal(session.position, 1);
    assert.equal(session.correct, 1);
    assert.equal(session.wrong_attempts, 0);
    assert.ok(!quizReply(session).embeds[0].description.includes('틀렸습니다'));
    for (let attempt = 0; attempt < 3; attempt += 1)
      session = economy.quiz.submit(
        session.id,
        userId,
        1,
        '틀린 답',
        null,
        attempt,
      );
    assert.equal(session.state, 'completed');
    assert.equal(session.reward_state, 'failed');
    assert.equal(session.wrong_attempts, 3);
    const failed = quizReply(session);
    assert.equal(
      failed.embeds[0].description,
      '저런, 실패했습니다. 다시 시도해보세요! ㅠㅠ',
    );
    for (const key of ['title', 'image', 'footer'])
      assert.equal(failed.embeds[0][key], undefined);
    assert.deepEqual(failed.components, []);
    assert.equal(store.member(guildId, userId).xp_milli, 0);
    assert.deepEqual(economy.quiz.rewards().items, []);
    assert.throws(() => economy.quiz.submit(session.id, userId, 1, '답 2'), {
      code: 'QUIZ_STALE',
    });
    assert.throws(() => economy.quiz.start(userId, 'retry-after-failure'), {
      code: 'QUIZ_COOLDOWN',
    });
  });

  it('shows a title-free custom ending with optional image and backfills legacy endings without rewriting settings', () => {
    const value = config(1);
    value.ending = {
      content: '끝까지 도착했어요!',
      imageUrl: 'https://images.example.test/ending.png',
    };
    configure(value);
    const completed = finish(economy.quiz.start(userId, 'custom-ending'));
    const body = quizReply(completed);
    assert.equal(body.embeds[0].title, undefined);
    assert.equal(body.embeds[0].description, value.ending.content);
    assert.equal(body.embeds[0].image.url, value.ending.imageUrl);
    assert.equal(body.embeds[0].footer, undefined);
    assert.deepEqual(body.components, []);
    for (const ending of [
      { content: 'x'.repeat(4096) },
      { content: '', imageUrl: value.ending.imageUrl },
    ])
      assert.deepEqual(
        validateXpSettings('quiz', { ending }, value).ending,
        ending,
      );
    delete value.ending;
    const legacy = JSON.stringify(value);
    store.database
      .prepare(
        "UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section='quiz'",
      )
      .run(legacy, guildId);
    const before = store.database
      .prepare("SELECT * FROM xp_settings WHERE guild_id=? AND section='quiz'")
      .get(guildId);
    assert.equal(
      store.settings(guildId, 'quiz').value.ending.content,
      '퀴즈를 모두 완료했습니다!',
    );
    assert.deepEqual(
      store.database
        .prepare(
          "SELECT * FROM xp_settings WHERE guild_id=? AND section='quiz'",
        )
        .get(guildId),
      before,
    );
    const legacyBody = quizReply({ ...completed, snapshot_json: legacy });
    assert.equal(legacyBody.embeds[0].description, '퀴즈를 모두 완료했습니다!');
    assert.equal(legacyBody.embeds[0].image, undefined);
  });

  it('adds zeroed retry counters to schema-21 sessions without changing existing fields and preserves them on repeated migrations', () => {
    configure(config(1));
    const session = economy.quiz.start(userId, 'retry-migration');
    store.database.exec(
      'ALTER TABLE xp_quiz_sessions DROP COLUMN wrong_attempts; PRAGMA user_version=21',
    );
    const columns = store.database
      .prepare('PRAGMA table_info(xp_quiz_sessions)')
      .all()
      .map(({ name }) => name)
      .join(',');
    const before = store.database
      .prepare(`SELECT ${columns} FROM xp_quiz_sessions`)
      .all();
    migrateXpDatabase(store.database);
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      28,
    );
    assert.deepEqual(
      store.database.prepare(`SELECT ${columns} FROM xp_quiz_sessions`).all(),
      before,
    );
    assert.equal(economy.quiz.get(session.id, userId).wrong_attempts, 0);
    economy.quiz.submit(session.id, userId, 0, '틀린 답');
    migrateXpDatabase(store.database);
    assert.equal(economy.quiz.get(session.id, userId).wrong_attempts, 1);
  });

  it('updates command visibility after dashboard settings commits without polling Discord or rewriting unchanged commands', async () => {
    store.activate(guildId, XP_OWNER_ID, now, 1);
    const save = (patch) =>
      economy.execute('settings.update', XP_OWNER_ID, {
        section: 'quiz',
        patch,
        version: store.settings(guildId, 'quiz').version,
      });
    economy.quiz.requestCommandSync();
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [false]);
    await save(config(1));
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [false, true]);
    await save({ hintLimit: 2 });
    await economy.quiz.tick();
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [false, true]);
    await save({ enabled: false });
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [false, true, false]);
    assert.throws(() => economy.quiz.start(userId, 'cached-command'), {
      code: 'QUIZ_DISABLED',
    });
  });

  it('retries command synchronization after the provider delay and reconciles persisted settings on runtime restart', async () => {
    let attempts = 0;
    economy.discord.syncQuizCommand = async (enabled) => {
      commandRequests.push(enabled);
      if (++attempts === 1)
        throw Object.assign(new Error('Discord rate limit'), {
          retryAfter: 45000,
        });
    };
    economy.quiz.requestCommandSync();
    await economy.quiz.tick();
    assert.throws(() => economy.quiz.start(userId, 'still-disabled'), {
      code: 'QUIZ_DISABLED',
    });
    now += 44999;
    await economy.quiz.tick();
    assert.equal(attempts, 1);
    now += 1;
    await economy.quiz.tick();
    assert.equal(attempts, 2);
    await economy.quiz.tick();
    assert.equal(attempts, 2);
    configure(config(1));
    economy.quiz = new XpQuiz(economy);
    economy.quiz.requestCommandSync();
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [false, false, true]);
  });

  it('applies the newest visibility setting during an in-flight request without blocking hint cleanup', async () => {
    configure(config(1));
    const session = economy.quiz.start(userId, 'visibility-and-hint');
    const expiring = hint(session, 0, 'visibility-hint');
    store.database
      .prepare('UPDATE xp_quiz_hints SET message_id=? WHERE id=?')
      .run(messageId, expiring.id);
    now = expiring.expires_at;
    let release, entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    economy.discord.syncQuizCommand = async (enabled) => {
      commandRequests.push(enabled);
      if (commandRequests.length === 1) {
        entered();
        await gate;
      }
    };
    economy.quiz.requestCommandSync();
    const pending = economy.quiz.tick();
    await waiting;
    const deletedWhilePending = hints.some(({ action }) => action === 'delete');
    configure({ enabled: false });
    economy.quiz.requestCommandSync();
    release();
    await pending;
    assert.equal(deletedWhilePending, true);
    await economy.quiz.tick();
    assert.deepEqual(commandRequests, [true, false]);
  });

  it('registers or removes only the quiz slash command while preserving other commands and context menus', async () => {
    const applicationId = '555555555555555555';
    const quizId = '666666666666666666';
    const commands = [
      { id: messageId, name: '출석', type: 1 },
      { id: '777777777777777777', name: '퀴즈', type: 2 },
      { id: quizId, name: '퀴즈', type: 1 },
    ];
    const requests = [];
    const adapter = createXpDiscord(
      {
        application: { id: applicationId },
        isReady: () => true,
        guilds: { cache: new Map([[guildId, { available: true }]]) },
        rest: {
          post: async (path, body) => {
            requests.push(['post', path, body]);
          },
          get: async (path) => {
            requests.push(['get', path]);
            return commands;
          },
          delete: async (path) => {
            requests.push(['delete', path]);
          },
        },
      },
      guildId,
      store,
    );
    await adapter.syncQuizCommand(true);
    await adapter.syncQuizCommand(false);
    commands.pop();
    await adapter.syncQuizCommand(false);
    assert.deepEqual(
      requests.map(([method]) => method),
      ['post', 'get', 'delete', 'get'],
    );
    const route = `/applications/${applicationId}/guilds/${guildId}/commands`;
    assert.equal(requests[0][1], route);
    assert.deepEqual(
      requests[0][2].body,
      xpCommands({ quizEnabled: true }).find(
        (command) => command.name === '퀴즈',
      ),
    );
    assert.equal(requests[2][1], `${route}/${quizId}`);
  });

  it('awards all-correct XP and durable roles once across attempts, configuration changes and process restarts', async () => {
    configure(config(1));
    let session = economy.quiz.start(userId, 'first');
    const result = economy.quiz.submit(session.id, userId, 0, '  답   １  ');
    assert.equal(result.correct, 1);
    assert.equal(result.reward_state, 'awarded');
    assert.equal(store.member(guildId, userId).xp_milli, 100000);
    assert.throws(() => economy.quiz.submit(session.id, userId, 0, '답 1'), {
      code: 'QUIZ_STALE',
    });
    await economy.tick();
    await economy.tick();
    assert.deepEqual(memberRoles, [roleId]);
    configure({ rewardXp: 200 });
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    now += 180000;
    session = economy.quiz.start(userId, 'second');
    assert.equal(finish(session).reward_state, 'already');
    assert.equal(store.member(guildId, userId).xp_milli, 100000);
    assert.equal(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_ledger WHERE kind='quiz_reward'")
        .get().n,
      1,
    );
  });

  it('respects manual reward role removal across member updates, stale jobs, restarts and rejoining', async () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'initial'));
    await economy.tick();
    assert.deepEqual(memberRoles, [roleId]);
    memberRoles = [];
    economy.memberUpdated(
      { userId, roleIds: [roleId], nickname: null },
      { userId, roleIds: [], nickname: null },
    );
    enqueueLevelRoles(store, guildId, userId, now, [roleId]);
    await economy.tick();
    assert.deepEqual(memberRoles, []);
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    store.leave(guildId, userId, ++now);
    memberJoinedAt = 2;
    store.activate(guildId, userId, ++now, memberJoinedAt);
    now += 180000;
    assert.equal(
      finish(economy.quiz.start(userId, 'again')).reward_state,
      'already',
    );
    enqueueLevelRoles(store, guildId, userId, now, [roleId]);
    await economy.tick();
    assert.deepEqual(memberRoles, []);
  });

  it('retries undelivered roles after restart without restoring an already delivered role', async () => {
    const secondRoleId = '666666666666666666';
    const rewardRoles = [...roles, { ...roles[0], id: secondRoleId }];
    store.updateSettings(
      guildId,
      'quiz',
      { ...config(1), rewardRoleIds: [roleId, secondRoleId] },
      store.settings(guildId, 'quiz').version,
      { userId: XP_OWNER_ID, roleIds: [], roles: rewardRoles },
      now,
    );
    economy.discord.roles = async () => rewardRoles;
    finish(economy.quiz.start(userId, 'partial-delivery'));
    await economy.tick();
    assert.deepEqual(memberRoles, [roleId]);
    memberRoles = [];
    economy.discord.addRole = async () => {
      throw new Error('Temporary Discord failure');
    };
    await economy.tick();
    assert.deepEqual(memberRoles, []);
    await economy.close();
    store.close();
    store = new XpStore(join(directory, 'quiz.sqlite'));
    economy = createEconomy();
    economy.discord.roles = async () => rewardRoles;
    now += 60000;
    await economy.tick();
    await economy.tick();
    assert.deepEqual(memberRoles, [secondRoleId]);
    memberRoles = [];
    enqueueLevelRoles(store, guildId, userId, now, [roleId, secondRoleId]);
    await economy.tick();
    assert.deepEqual(memberRoles, []);
  });

  it('does not restore a reward role that was already present when first delivery was acknowledged', async () => {
    configure(config(1));
    memberRoles = [roleId];
    finish(economy.quiz.start(userId, 'existing-role'));
    await economy.tick();
    memberRoles = [];
    enqueueLevelRoles(store, guildId, userId, now, [roleId]);
    await economy.tick();
    assert.deepEqual(memberRoles, []);
  });

  it('upgrades schema 22 without replaying historical roles or changing reward claims and balances', async () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'historical'));
    const db = store.database;
    db.exec(
      'ALTER TABLE xp_quiz_rewards DROP COLUMN pending_role_ids_json; PRAGMA user_version=22;',
    );
    const claims = db.prepare('SELECT * FROM xp_quiz_rewards').all();
    const members = db.prepare('SELECT * FROM xp_members').all();
    const ledger = db.prepare('SELECT * FROM xp_ledger').all();
    migrateXpDatabase(db);
    migrateXpDatabase(db);
    assert.deepEqual(
      db
        .prepare(
          'SELECT guild_id,user_id,xp,role_ids_json,awarded_at FROM xp_quiz_rewards',
        )
        .all(),
      claims,
    );
    assert.deepEqual(db.prepare('SELECT * FROM xp_members').all(), members);
    assert.deepEqual(db.prepare('SELECT * FROM xp_ledger').all(), ledger);
    await economy.tick();
    assert.deepEqual(memberRoles, []);
  });

  it('does not award partial scores and rejects old pages, foreign users and sessions invalidated by edits', () => {
    configure(config(2));
    let session = economy.quiz.start(userId, 'first');
    assert.equal(finish(session, true).reward_state, 'failed');
    assert.equal(store.member(guildId, userId).xp_milli, 0);
    now += 180000;
    session = economy.quiz.start(userId, 'next');
    assert.throws(() => economy.quiz.get(session.id, XP_OWNER_ID, 0), {
      code: 'QUIZ_STALE',
    });
    economy.quiz.submit(session.id, userId, 0, '답 1');
    assert.throws(() => economy.quiz.submit(session.id, userId, 0, '답 1'), {
      code: 'QUIZ_STALE',
    });
    configure({ hintLimit: 2 });
    assert.throws(() => economy.quiz.get(session.id, userId), {
      code: 'QUIZ_CHANGED',
    });
    configure({ enabled: false });
    assert.throws(() => economy.quiz.start(userId, 'disabled'), {
      code: 'QUIZ_DISABLED',
    });
  });

  it('logs every full completion atomically without rewarding repeats or logging wrong attempts', async () => {
    configure(config(1));
    const channelId = '555555555555555555';
    store.updateSettings(
      guildId,
      'logs',
      { quiz: channelId },
      0,
      { userId: XP_OWNER_ID, roleIds: [], roles },
      now,
    );
    const records = () =>
      store.database
        .prepare("SELECT * FROM xp_log_deliveries WHERE kind='quiz'")
        .all();
    assert.equal(
      finish(economy.quiz.start(userId, 'incorrect-log'), true).reward_state,
      'failed',
    );
    assert.equal(records().length, 0);
    now += 180000;
    store.database.exec(
      "CREATE TRIGGER reject_quiz_log BEFORE INSERT ON xp_log_deliveries WHEN NEW.kind='quiz' BEGIN SELECT RAISE(ABORT,'no log'); END;",
    );
    const session = economy.quiz.start(userId, 'atomic-log');
    assert.throws(() => finish(session), /no log/);
    assert.equal(store.member(guildId, userId).xp_milli, 0);
    assert.deepEqual(economy.quiz.rewards().items, []);
    assert.equal(hasCompletedQuiz(store, guildId, userId), false);
    assert.equal(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_jobs WHERE kind='levelrole'")
        .get().n,
      0,
    );
    assert.equal(economy.quiz.get(session.id, userId).position, 0);
    store.database.exec('DROP TRIGGER reject_quiz_log');
    assert.equal(finish(session).reward_state, 'awarded');
    assert.equal(records().length, 1);
    assert.equal(records()[0].channel_id, channelId);
    now += 180000;
    assert.equal(
      finish(economy.quiz.start(userId, 'repeated-log')).reward_state,
      'already',
    );
    assert.equal(records().length, 2);
    const sent = [];
    economy.discord.logChannel = async () => {};
    economy.discord.logMessage = async (id, body, nonce) => {
      sent.push({ id, body, nonce });
      return { id: messageId };
    };
    await economy.logs.tick();
    await economy.logs.tick();
    assert.equal(sent.length, 2);
    assert.equal(sent[0].id, channelId);
    assert.deepEqual(sent[0].body.allowed_mentions, {
      parse: [],
      replied_user: false,
    });
    const embed = sent[0].body.embeds[0];
    assert.equal(embed.title, '퀴즈 완수');
    assert.ok(embed.description.includes(`<@${userId}>`));
    assert.ok(embed.description.includes('보상 역할'));
    assert.ok(embed.description.includes(`<@&${roleId}>`));
    assert.ok(!embed.description.includes('회수 검토 역할'));
    assert.ok(embed.description.includes('대기열'));
    assert.ok(!JSON.stringify(embed).includes('답 1'));
    assert.equal(store.member(guildId, userId).xp_milli, 100000);
    assert.equal(economy.quiz.rewards().items.length, 2);
    assert.equal(economy.quiz.rewards().items[0].amountXp, 0);
  });

  it('pages immutable completion records with quiz permission even while disabled and rejects invalid cursors', async () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'history-first'));
    configure({ rewardXp: 0 });
    store.activate(guildId, XP_OWNER_ID, now, 1);
    const second = economy.quiz.start(XP_OWNER_ID, 'history-role-only');
    economy.quiz.submit(second.id, XP_OWNER_ID, 0, '답 1');
    store.database
      .prepare(
        'INSERT INTO xp_quiz_rewards(guild_id,user_id,xp,role_ids_json,awarded_at) VALUES (?,?,?,?,?)',
      )
      .run('999999999999999999', userId, 999, '[]', now);
    configure({ enabled: false, rewardXp: 999, rewardRoleIds: [] });
    const api = { config: { guildId }, store, economy };
    const read = (suffix = '', id = userId, permissions = ['quiz.manage']) =>
      XpApi.prototype.route.call(
        api,
        'GET',
        new URL(`/api/quiz/rewards${suffix}`, 'https://api.test'),
        null,
        { actor: { userId: id, roleIds: [] }, permissions },
      );
    for (const permissions of [[], ['audit.view', 'admin.view']])
      await assert.rejects(read('', userId, permissions), {
        code: 'FORBIDDEN',
      });
    const first = await read('?limit=1');
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].userId, XP_OWNER_ID);
    assert.equal(first.items[0].amountXp, 0);
    assert.deepEqual(first.items[0].rewardRoleIds, [roleId]);
    assert.equal(first.nextCursor, first.items[0].id);
    const next = await read(`?limit=1&before=${first.nextCursor}`);
    assert.deepEqual(next.items[0], {
      id: 2,
      userId,
      amountXp: 100,
      createdAt: now,
      kind: 'quiz',
      attempts: 1,
      rewardRoleIds: [roleId],
    });
    assert.equal(next.nextCursor, null);
    assert.equal((await read('', XP_OWNER_ID, [])).items.length, 2);
    assert.deepEqual((await read('?before=1')).items, []);
    assert.ok(!JSON.stringify(await read()).includes('답 1'));
    for (const query of [
      '?limit=0',
      '?limit=51',
      '?before=0',
      '?before=-1',
      '?before=9007199254740992',
      '?before=1&before=2',
      '?userId=123',
    ])
      await assert.rejects(read(query), { code: 'INVALID_REQUEST' });
    const insert = store.database.prepare(
      'INSERT INTO xp_quiz_completions(guild_id,user_id,xp,role_ids_json,completed_at) VALUES (?,?,?,?,?)',
    );
    store.transaction(() => {
      for (let index = 0; index < 49; index += 1)
        insert.run(
          guildId,
          String(600000000000000000n + BigInt(index)),
          0,
          '[]',
          now,
        );
    });
    const page = await read();
    assert.equal(page.items.length, 50);
    assert.equal(page.nextCursor, 4);
    const last = await read(`?before=${page.nextCursor}`);
    assert.equal(last.items.length, 1);
    assert.equal(last.items[0].userId, userId);
    assert.equal(last.nextCursor, null);
  });

  it('merges Santa and quiz completions chronologically with unique cursors and stable ties', () => {
    const other = '666666666666666666';
    const late = '777777777777777777';
    const foreign = '999999999999999999';
    const quiz = store.database.prepare(
      'INSERT INTO xp_quiz_completions(guild_id,user_id,xp,role_ids_json,completed_at) VALUES (?,?,?,?,?)',
    );
    const santa = store.database.prepare(
      'INSERT INTO xp_santa_rewards(guild_id,user_id,run_id,awarded_at) VALUES (?,?,?,?)',
    );
    quiz.run(guildId, userId, 100, JSON.stringify([roleId]), now);
    quiz.run(guildId, XP_OWNER_ID, 0, '[]', now + 100);
    santa.run(guildId, userId, 'existing-success', now + 200);
    santa.run(guildId, other, 'tied-success', now + 100);
    store.database
      .prepare('INSERT INTO xp_santa_attempts VALUES (?,?,?)')
      .run(guildId, other, 6);
    quiz.run(foreign, userId, 999, '[]', now + 1000);
    santa.run(foreign, other, 'foreign-success', now + 1000);
    const first = economy.quiz.rewards({ limit: 2 });
    assert.deepEqual(
      first.items.map(({ kind, userId: id, amountXp }) => [kind, id, amountXp]),
      [
        ['santa', userId, 1225],
        ['santa', other, 1225],
      ],
    );
    assert.deepEqual(first.items[0].rewardRoleIds, [SANTA_REWARD_ROLE_ID]);
    assert.deepEqual(
      first.items.map(({ attempts }) => attempts),
      [0, 6],
    );
    quiz.run(guildId, late, 50, '[]', now + 500);
    const next = economy.quiz.rewards({
      limit: 2,
      before: first.nextCursor,
    });
    assert.deepEqual(
      next.items.map(({ kind, userId: id, amountXp }) => [kind, id, amountXp]),
      [
        ['quiz', XP_OWNER_ID, 0],
        ['quiz', userId, 100],
      ],
    );
    assert.equal(next.nextCursor, null);
    assert.ok(next.items.every(({ attempts }) => attempts === 0));
    assert.equal(
      new Set([...first.items, ...next.items].map(({ id }) => id)).size,
      4,
    );
    assert.equal(economy.quiz.rewards().items[0].userId, late);
    store.database.prepare('UPDATE xp_santa_attempts SET count=count+1').run();
    assert.equal(
      economy.quiz
        .rewards()
        .items.find(({ kind, userId: id }) => kind === 'santa' && id === other)
        .attempts,
      7,
    );
    assert.equal(store.member(guildId, userId).xp_milli, 0);
    assert.equal(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_log_deliveries')
        .get().n,
      0,
    );
  });

  it('shares three hint uses across five questions, prevents double use, encrypts tokens and deletes at the exact deadline', async () => {
    configure(config());
    const session = economy.quiz.start(userId, 'hints');
    let first;
    for (let index = 0; index < 3; index += 1) {
      const current = hint(session, index, `hint-${index}`);
      first ??= current;
      assert.notEqual(current.token_cipher, 'private-test-interaction-token');
      assert.equal(
        openQuizToken(current.token_cipher, secret),
        'private-test-interaction-token',
      );
      store.database
        .prepare('UPDATE xp_quiz_hints SET message_id=? WHERE id=?')
        .run(messageId, current.id);
      assert.throws(() => hint(session, index, `again-${index}`), {
        code: 'QUIZ_HINT_USED',
      });
      economy.quiz.submit(session.id, userId, index, `답 ${index + 1}`);
    }
    assert.throws(() => hint(session, 3, 'fourth'), {
      code: 'QUIZ_HINT_LIMIT',
    });
    const current = economy.quiz.get(session.id, userId, 3);
    assert.equal(quizReply(current).components[0].components[0].disabled, true);
    now += 1000;
    await economy.quiz.tick();
    assert.equal(hints.length, 3);
    assert.equal(
      hints[0].body.embeds[0].footer.text,
      '9초 뒤 자동으로 삭제됩니다.',
    );
    economy.quiz = new XpQuiz(economy);
    now = first.expires_at;
    await economy.quiz.tick();
    assert.equal(hints.filter((item) => item.action === 'delete').length, 3);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_hints').get().n,
      0,
    );
    assert.equal(
      JSON.parse(economy.quiz.get(session.id, userId).hinted_json).length,
      3,
    );
  });

  it('keeps the active page and hint quota unchanged if the final reward transaction fails', () => {
    configure(config(1));
    const session = economy.quiz.start(userId, 'failed');
    store.database.exec(
      "CREATE TRIGGER reject_quiz BEFORE INSERT ON xp_ledger WHEN NEW.kind='quiz_reward' BEGIN SELECT RAISE(ABORT,'no credit'); END;",
    );
    assert.throws(() => finish(session), /no credit/);
    assert.equal(economy.quiz.get(session.id, userId).position, 0);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_rewards').get()
        .n,
      0,
    );
  });

  it('reserves quiz roles in both directions, including after removing them from the current configuration', () => {
    configure(config(1));
    const actor = { userId: XP_OWNER_ID, roleIds: [], roles };
    const levelSettings = {
      enabled: true,
      rules: [{ roleId, fromLevel: 1, removeLevel: null }],
    };
    assert.throws(
      () =>
        store.updateSettings(
          guildId,
          'levelroles',
          levelSettings,
          0,
          actor,
          now,
        ),
      { code: 'QUIZ_ROLE_CONFLICT' },
    );
    assert.throws(
      () =>
        store.updateSettings(
          guildId,
          'forumrewards',
          { adminRoleIds: [roleId] },
          0,
          actor,
          now,
        ),
      { code: 'QUIZ_ROLE_CONFLICT' },
    );
    finish(economy.quiz.start(userId, 'claim'));
    configure({ rewardRoleIds: [] });
    assert.throws(
      () =>
        store.updateSettings(
          guildId,
          'access',
          { adminRoles: { [roleId]: ['audit.view'] } },
          0,
          actor,
          now,
        ),
      { code: 'QUIZ_ROLE_CONFLICT' },
    );
    assert.throws(
      () =>
        store.updateSettings(
          guildId,
          'levelroles',
          levelSettings,
          0,
          actor,
          now,
        ),
      { code: 'QUIZ_ROLE_CONFLICT' },
    );
  });

  it('delivers pending roles after settings changes and retains the claim through member leave/rejoin', async () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'initial'));
    configure({ rewardRoleIds: [] });
    enqueueLevelRoles(store, guildId, userId, now);
    await economy.tick();
    assert.deepEqual(memberRoles, [roleId]);
    store.leave(guildId, userId, ++now);
    store.activate(guildId, userId, ++now, 2);
    now += 180000;
    assert.equal(
      finish(economy.quiz.start(userId, 'rejoined')).reward_state,
      'already',
    );
    assert.equal(store.member(guildId, userId).xp_milli, 0);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_rewards').get()
        .n,
      1,
    );
  });

  it('keeps no-reward attempts eligible for a later configured reward', () => {
    configure({ ...config(1), rewardXp: 0, rewardRoleIds: [] });
    assert.equal(
      finish(economy.quiz.start(userId, 'practice')).reward_state,
      'none',
    );
    configure({ rewardXp: 50 });
    now += 180000;
    assert.equal(
      finish(economy.quiz.start(userId, 'rewarded')).reward_state,
      'awarded',
    );
    assert.equal(store.member(guildId, userId).xp_milli, 50000);
    assert.deepEqual(
      economy.quiz.rewards().items.map(({ amountXp }) => amountXp),
      [50, 0],
    );
  });

  it('counts valid new quiz starts cumulatively, without counting retries or cooldown failures, and keeps completion eligibility', () => {
    configure(config(1));
    const attempts = () =>
      store.database
        .prepare(
          'SELECT attempts FROM xp_quiz_progress WHERE guild_id=? AND user_id=?',
        )
        .get(guildId, userId).attempts;
    const first = economy.quiz.start(userId, 'first');
    economy.quiz.start(userId, 'first');
    assert.equal(attempts(), 1);
    assert.throws(() => economy.quiz.start(userId, 'too-soon'), {
      code: 'QUIZ_COOLDOWN',
    });
    assert.equal(attempts(), 1);
    finish(first, true);
    assert.equal(hasCompletedQuiz(store, guildId, userId), false);
    now += 60000;
    finish(economy.quiz.start(userId, 'complete'));
    assert.equal(hasCompletedQuiz(store, guildId, userId), true);
    now += 60000;
    const failed = economy.quiz.start(userId, 'failed-after-completion');
    finish(failed, true);
    assert.equal(hasCompletedQuiz(store, guildId, userId), true);
    assert.equal(attempts(), 3);
    assert.equal(economy.quiz.rewards().items[0].attempts, 3);
    assert.equal(hasCompletedQuiz(store, 'another-guild', userId), false);
  });

  it('records and logs every no-reward completion without consuming the later lifetime reward', () => {
    configure({ ...config(1), rewardXp: 0, rewardRoleIds: [] });
    store.updateSettings(
      guildId,
      'logs',
      { quiz: '555555555555555555' },
      0,
      { userId: XP_OWNER_ID, roleIds: [], roles },
      now,
    );
    finish(economy.quiz.start(userId, 'practice'));
    now += 60000;
    finish(economy.quiz.start(userId, 'practice-again'));
    assert.equal(hasCompletedQuiz(store, guildId, userId), true);
    const records = economy.quiz.rewards().items;
    assert.equal(records.length, 2);
    assert.ok(
      records.every(
        ({ amountXp, rewardRoleIds, attempts }) =>
          amountXp === 0 && rewardRoleIds.length === 0 && attempts === 2,
      ),
    );
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_rewards').get()
        .n,
      0,
    );
    const logs = store.database
      .prepare("SELECT payload_json FROM xp_log_deliveries WHERE kind='quiz'")
      .all();
    assert.equal(logs.length, 2);
    assert.ok(
      logs.every(
        ({ payload_json }) =>
          JSON.parse(payload_json).embeds[0].title === '퀴즈 완수',
      ),
    );
    configure({ rewardXp: 50 });
    now += 60000;
    finish(economy.quiz.start(userId, 'paid'));
    assert.equal(store.member(guildId, userId).xp_milli, 50000);
    assert.equal(economy.quiz.rewards().items.length, 3);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_rewards').get()
        .n,
      1,
    );
  });

  it('backfills verified quiz eligibility and original payout history without fabricating attempts or sending old logs', () => {
    configure(config(1));
    finish(economy.quiz.start(userId, 'old-paid'));
    store.activate(guildId, XP_OWNER_ID, now, 1);
    configure({ rewardXp: 0, rewardRoleIds: [] });
    const practice = economy.quiz.start(XP_OWNER_ID, 'old-practice');
    economy.quiz.submit(practice.id, XP_OWNER_ID, 0, '답 1');
    const failedUser = '666666666666666666';
    store.activate(guildId, failedUser, now, 1);
    configure({ ...config(2), rewardXp: 0, rewardRoleIds: [] });
    const failed = economy.quiz.start(failedUser, 'old-partial-failure');
    economy.quiz.submit(failed.id, failedUser, 0, '답 1');
    for (let attempt = 0; attempt < 3; attempt += 1)
      economy.quiz.submit(failed.id, failedUser, 1, '틀린 답', null, attempt);
    const balance = store.member(guildId, userId).xp_milli;
    store.database.exec(
      'DROP TABLE xp_quiz_progress; DROP TABLE xp_quiz_completions; PRAGMA user_version=26;',
    );
    migrateXpDatabase(store.database);
    assert.equal(hasCompletedQuiz(store, guildId, userId), true);
    assert.equal(hasCompletedQuiz(store, guildId, XP_OWNER_ID), true);
    assert.equal(hasCompletedQuiz(store, guildId, failedUser), false);
    const rows = economy.quiz.rewards().items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 2);
    assert.equal(rows[0].amountXp, 100);
    assert.equal(rows[0].attempts, 0);
    assert.equal(store.member(guildId, userId).xp_milli, balance);
    assert.equal(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_log_deliveries')
        .get().n,
      0,
    );
  });

  it('filters the full shared history by kind, nickname or ID, dates and actual XP or role rewards', async () => {
    const insert = store.database.prepare(
      'INSERT INTO xp_quiz_completions(guild_id,user_id,xp,role_ids_json,completed_at) VALUES(?,?,?,?,?)',
    );
    insert.run(guildId, userId, 0, JSON.stringify([roleId]), now);
    insert.run(guildId, XP_OWNER_ID, 0, '[]', now + 2);
    insert.run('999999999999999999', userId, 999, '[]', now + 3);
    store.database
      .prepare(
        'INSERT INTO xp_santa_rewards(guild_id,user_id,run_id,awarded_at) VALUES(?,?,?,?)',
      )
      .run(guildId, userId, 'old-santa', now + 1);
    store.rememberMemberNames(
      guildId,
      [{ userId, displayName: '회원%_ 이름' }],
      now,
    );
    const read = (query = '') =>
      XpApi.prototype.route.call(
        { config: { guildId }, store, economy },
        'GET',
        new URL(`/api/quiz/rewards${query}`, 'https://api.test'),
        null,
        { actor: { userId, roleIds: [] }, permissions: ['quiz.manage'] },
      );
    assert.equal((await read('?kind=quiz')).items.length, 2);
    assert.equal((await read('?kind=santa')).items.length, 1);
    assert.equal((await read('?q=%25_')).items.length, 2);
    assert.equal((await read(`?q=${userId}`)).items.length, 2);
    assert.equal((await read('?q=%27%20OR%201%3D1')).items.length, 0);
    assert.equal((await read('?rewarded=yes')).items.length, 2);
    assert.equal((await read('?rewarded=no')).items[0].userId, XP_OWNER_ID);
    const from = new Date(now).toISOString();
    const to = new Date(now + 1).toISOString();
    const query = `?from=${from}&to=${to}&rewarded=yes&limit=1`;
    const first = await read(query);
    assert.equal(first.items[0].kind, 'santa');
    const last = await read(`${query}&before=${first.nextCursor}`);
    assert.equal(last.items[0].kind, 'quiz');
    assert.equal(last.nextCursor, null);
    assert.equal((await read(`?from=${from}&to=${from}`)).items.length, 1);
    for (const invalid of [
      '?kind=other',
      '?rewarded=all',
      '?q=%00',
      `?q=${'x'.repeat(201)}`,
      '?from=not-a-date',
      '?from=2026-02-30T00:00:00Z',
      `?from=${to}&to=${from}`,
      '?kind=quiz&kind=santa',
    ]) {
      await assert.rejects(read(invalid), { code: 'INVALID_REQUEST' });
    }
  });

  it('does not expose answer keys through settings endpoints to ordinary members or audit-only administrators', async () => {
    configure(config(1));
    const api = { config: { guildId }, store, economy };
    const read = (path, id, permissions) =>
      XpApi.prototype.route.call(
        api,
        'GET',
        new URL(path, 'https://api.test'),
        null,
        { actor: { userId: id, roleIds: [] }, permissions },
      );
    assert.equal(
      (await read('/api/settings', XP_OWNER_ID, [])).sections.quiz.value
        .questions[0].answer,
      '답 1',
    );
    for (const permissions of [[], ['audit.view', 'admin.view']]) {
      assert.equal(
        (await read('/api/settings', userId, permissions)).sections.quiz,
        undefined,
      );
      await assert.rejects(read('/api/settings/quiz', userId, permissions), {
        code: 'FORBIDDEN',
      });
    }
  });

  it('retries failed hint deletion without restoring uses and accepts an already-deleted message', async () => {
    configure(config(1));
    const session = economy.quiz.start(userId, 'retry-hint');
    const row = hint(session, 0, 'retry-click');
    store.database
      .prepare('UPDATE xp_quiz_hints SET message_id=? WHERE id=?')
      .run(messageId, row.id);
    economy.discord.quizHintMessage = async () => {
      throw Object.assign(new Error('Retry deletion'), { code: 50013 });
    };
    now = row.expires_at;
    await economy.quiz.tick();
    assert.equal(
      store.database.prepare('SELECT next_attempt_at FROM xp_quiz_hints').get()
        .next_attempt_at,
      now + 5000,
    );
    economy.discord.quizHintMessage = async () => {
      throw Object.assign(new Error('Already deleted'), { code: 10008 });
    };
    now += 5000;
    await economy.quiz.tick();
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_hints').get().n,
      0,
    );
    assert.deepEqual(
      JSON.parse(economy.quiz.get(session.id, userId).hinted_json),
      [0],
    );
  });

  it('sends a public follow-up hint while updating its source through the component interaction webhook', async () => {
    configure(config(1));
    const session = economy.quiz.start(userId, 'hint-command');
    let update, delivery;
    const interaction = {
      id: 'hint-click',
      guildId,
      user: { id: userId },
      applicationId: '555555555555555555',
      token: 'private-test-interaction-token',
      customId: `xq:hint:${session.id}:0`,
      message: {
        id: messageId,
        edit: () =>
          assert.fail('Quiz updates must use the interaction webhook.'),
      },
      isButton: () => true,
      isChatInputCommand: () => false,
      isModalSubmit: () => false,
      deferUpdate: async () => {
        interaction.deferred = true;
      },
      followUp: async (body) => {
        delivery = body;
        return { id: '666666666666666666' };
      },
      editReply: async (body) => {
        update = body;
      },
    };
    await economy.quiz.handle(interaction, { active: true }, () => false);
    assert.equal(delivery.flags, undefined);
    assert.equal(delivery.embeds[0].description, '힌트 1');
    assert.equal(update.components[0].components[0].disabled, true);
    const row = store.database.prepare('SELECT * FROM xp_quiz_hints').get();
    assert.equal(row.message_id, '666666666666666666');
    now += 1000;
    await economy.quiz.tick();
    assert.equal(hints[0].row.message_id, row.message_id);
  });

  it('edits and deletes only the tracked hint webhook message without a bot Authorization header', async () => {
    const requests = [];
    const adapter = createXpDiscord(
      {
        token: secret,
        rest: {
          patch: async (route, options) => requests.push({ route, ...options }),
          delete: async (route, options) =>
            requests.push({ route, ...options }),
        },
      },
      guildId,
      store,
    );
    const row = {
      token_cipher: adapter.sealQuizToken('private-test-interaction-token'),
      application_id: '555555555555555555',
      message_id: messageId,
    };
    await adapter.quizHintMessage('edit', row, {
      embeds: [{ description: '힌트' }],
    });
    await adapter.quizHintMessage('delete', row);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(
        request.route,
        `/webhooks/${row.application_id}/private-test-interaction-token/messages/${messageId}`,
      );
      assert.equal(request.auth, false);
    }
    assert.deepEqual(requests[0].body.allowed_mentions, { parse: [] });
    assert.ok(!JSON.stringify(row).includes('private-test-interaction-token'));
  });

  it('privately reports the rounded remaining cooldown before deferring a public message or refreshing the member', async () => {
    configure(config(1));
    const first = economy.quiz.start(userId, 'private-limit-first');
    now += 1001;
    let response;
    economy.trusted = async () =>
      assert.fail('A blocked start must not refresh the member.');
    const interaction = {
      id: 'private-limit-retry',
      guildId,
      user: { id: userId },
      commandName: '퀴즈',
      isChatInputCommand: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      deferReply: async () =>
        assert.fail('A cooldown rejection must not create a public response.'),
      editReply: async () =>
        assert.fail('A cooldown rejection must not edit the existing quiz.'),
      reply: async (body) => {
        response = body;
      },
    };
    await handleXpInteraction(
      interaction,
      store,
      { active: true },
      () => false,
      economy,
    );
    assert.equal(response.flags, MessageFlags.Ephemeral);
    assert.match(response.content, /1분에 한 번/);
    assert.match(response.content, /남은 시간: 0분 59초/);
    assert.deepEqual(economy.quiz.get(first.id, userId), first);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_sessions').get()
        .n,
      1,
    );
  });

  it('rejects other members from public answer, hint and submission controls without changing the owner quiz', async () => {
    configure(config(1));
    const first = economy.quiz.start(userId, 'owner-public-quiz');
    economy.trusted = async () =>
      assert.fail('Foreign quiz controls must not reach member refresh.');
    for (const action of ['answer', 'hint', 'submit']) {
      let response;
      const interaction = {
        id: `foreign-${action}`,
        guildId,
        user: { id: XP_OWNER_ID },
        message: { id: messageId },
        customId: `xq:${action}:${first.id}:0`,
        isChatInputCommand: () => false,
        isButton: () => action !== 'submit',
        isModalSubmit: () => action === 'submit',
        deferUpdate: async () => {
          interaction.deferred = true;
        },
        showModal: async () =>
          assert.fail('Other members must not open the owner modal.'),
        editReply: async () =>
          assert.fail('Other members must not edit the owner message.'),
        followUp: async (body) => {
          response = body;
        },
        reply: async (body) => {
          response = body;
        },
      };
      await handleXpInteraction(
        interaction,
        store,
        { active: true },
        () => false,
        economy,
      );
      assert.equal(response.flags, MessageFlags.Ephemeral);
      assert.deepEqual(economy.quiz.get(first.id, userId), first);
    }
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_hints').get().n,
      0,
    );
    assert.equal(store.member(guildId, userId).xp_milli, 0);
  });

  it('opens owner-bound modals and advances the same public quiz through untitled questions to a public result', async () => {
    configure(config(2));
    const tracker = { guildId, active: true };
    let response, modal;
    const message = { id: messageId };
    const base = {
      guildId,
      user: { id: userId },
      applicationId: '555555555555555555',
      isButton: () => false,
      isModalSubmit: () => false,
      editReply: async (value) => {
        response = value;
        return message;
      },
      reply: async (value) => assert.fail(JSON.stringify(value)),
      followUp: async (value) => assert.fail(JSON.stringify(value)),
    };
    const start = {
      ...base,
      id: 'command',
      commandName: '퀴즈',
      isChatInputCommand: () => true,
      deferReply: async (value) => {
        assert.equal(value?.flags, undefined);
        start.deferred = true;
      },
    };
    await handleXpInteraction(start, store, tracker, () => false, economy);
    assert.equal(response.embeds[0].title, undefined);
    const customId = response.components[0].components[1].custom_id;
    const button = {
      ...base,
      message,
      isChatInputCommand: () => false,
      isButton: () => true,
      customId,
      deferReply: async () => assert.fail('Opening a modal cannot defer.'),
      deferUpdate: async () => assert.fail('Opening a modal cannot defer.'),
      showModal: async (value) => {
        modal = value;
      },
    };
    await handleXpInteraction(button, store, tracker, () => false, economy);
    assert.equal(modal.components[0].content, '문제 1');
    const submit = {
      ...base,
      message,
      isChatInputCommand: () => false,
      isModalSubmit: () => true,
      customId: modal.custom_id,
      fields: { getTextInputValue: () => '틀린 답' },
      deferUpdate: async () => {
        submit.deferred = true;
      },
    };
    await handleXpInteraction(submit, store, tracker, () => false, economy);
    assert.ok(
      response.embeds[0].description.includes(
        '> 틀렸습니다. 다시 시도해보세요!\n> -# (남은 재도전 2)',
      ),
    );
    let staleReply;
    await handleXpInteraction(
      {
        ...submit,
        followUp: async (value) => {
          staleReply = value;
        },
      },
      store,
      tracker,
      () => false,
      economy,
    );
    assert.equal(staleReply.flags, MessageFlags.Ephemeral);
    button.customId = response.components[0].components[1].custom_id;
    await handleXpInteraction(button, store, tracker, () => false, economy);
    submit.customId = modal.custom_id;
    submit.fields.getTextInputValue = () => '답 1';
    await handleXpInteraction(submit, store, tracker, () => false, economy);
    assert.equal(response.embeds[0].title, undefined);
    assert.equal(
      response.components[0].components[1].custom_id.split(':')[3],
      '1',
    );
    submit.customId = response.components[0].components[1].custom_id.replace(
      ':answer:',
      ':submit:',
    );
    submit.fields.getTextInputValue = () => '답 2';
    await handleXpInteraction(submit, store, tracker, () => false, economy);
    assert.equal(response.embeds[0].title, undefined);
    assert.equal(response.embeds[0].description, '퀴즈를 모두 완료했습니다!');
    assert.equal(response.flags, undefined);
    assert.deepEqual(response.components, []);
    assert.equal(store.member(guildId, userId).xp_milli, 100000);
    assert.equal(economy.quiz.rewards().items.length, 1);
    assert.equal(defaultXpSettings('quiz').enabled, false);
  });

  for (const failAt of ['deferReply', 'deferUpdate', 'showModal', 'followUp']) {
    it(`contains quiz ${failAt} and error-response failures without retaining member locks`, async () => {
      configure(config(1));
      const unknown = () =>
        Object.assign(new Error('Unknown interaction'), {
          code: 10062,
          status: 404,
        });
      const session = economy.quiz.start(userId, '555555555555555555');
      const interaction = {
        id: '555555555555555555',
        applicationId: '666666666666666666',
        token: 'private-test-interaction-token',
        guildId,
        user: { id: userId },
        commandName: '퀴즈',
        customId: `xq:${failAt === 'showModal' ? 'answer' : 'hint'}:${session.id}:0`,
        isChatInputCommand: () => failAt === 'deferReply',
        isButton: () => failAt !== 'deferReply',
        isModalSubmit: () => false,
        message: { id: messageId },
        deferReply: async () => {
          throw unknown();
        },
        deferUpdate: async () => {
          if (failAt === 'deferUpdate') throw unknown();
          interaction.deferred = true;
        },
        showModal: async () => {
          throw unknown();
        },
        followUp: async () => {
          throw unknown();
        },
        reply: async () => {
          throw unknown();
        },
      };
      await economy.quiz.handle(interaction, { active: true }, () => false);
      assert.equal(economy.quiz.users.size, 0);
      const rows = store.database
        .prepare(
          "SELECT id,details_json FROM xp_audit WHERE action='diagnostic.quiz' ORDER BY id",
        )
        .all();
      const [primary, secondary] = rows.map((row) =>
        JSON.parse(row.details_json),
      );
      assert.equal(primary.code, 'QUIZ_INTERACTION_FAILED');
      assert.equal(primary.error.code, 10062);
      assert.equal(secondary.code, 'ERROR_RESPONSE_FAILED');
      assert.equal(secondary.relatedAuditId, rows[0].id);
      assert.equal(secondary.error.code, 10062);
      assert.equal(economy.quiz.rewards().items.length, 0);
      assert.equal(
        store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_quiz_sessions')
          .get().n,
        1,
      );
    });
  }

  it('rejects overlapping interactions from one member instead of publishing competing quiz pages', async () => {
    configure(config(1));
    let unlock, entered;
    const gate = new Promise((resolve) => {
      unlock = resolve;
    });
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    economy.trusted = async () => {
      entered();
      await gate;
    };
    const responses = new Map();
    const make = (id) => {
      const interaction = {
        id,
        guildId,
        user: { id: userId },
        commandName: '퀴즈',
        isChatInputCommand: () => true,
        isButton: () => false,
        isModalSubmit: () => false,
        deferReply: async () => {
          interaction.deferred = true;
        },
        editReply: async (body) => {
          responses.set(id, body);
          return { id: messageId };
        },
        reply: async (body) => {
          assert.equal(body.flags, MessageFlags.Ephemeral);
          responses.set(id, body);
        },
      };
      return interaction;
    };
    const first = economy.quiz.handle(
      make('first-click'),
      { active: true },
      () => false,
    );
    await waiting;
    const second = economy.quiz.handle(
      make('second-click'),
      { active: true },
      () => false,
    );
    unlock();
    await Promise.all([first, second]);
    assert.match(responses.get('second-click').content, /이전 퀴즈 요청/);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_quiz_sessions').get()
        .n,
      1,
    );
  });
});
