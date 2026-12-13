import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpError } from '../src/xp-errors.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { handleXpInteraction, xpCommands, xpReply } from '../src/xp-bot.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const otherId = '333333333333333333';
const timestamp = Date.parse('2026-12-09T12:00:00+09:00');

describe('Target level progress', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
  });
  afterEach(() => store.close());

  function setXp(user, milli, guild = guildId) {
    store.activate(guild, user, timestamp, 1);
    store.database
      .prepare(
        'UPDATE xp_members SET xp_milli=? WHERE guild_id=? AND user_id=?',
      )
      .run(milli, guild, user);
  }
  function interaction(goal = null, user = null) {
    return {
      commandName: XP_KO.levelCommand,
      guildId,
      user: { id: userId, username: '본인' },
      member: { nickname: '내 별명' },
      options: {
        getUser(name) {
          expect(name).to.equal('대상');
          return user;
        },
        getInteger(name) {
          expect(name).to.equal('목표');
          return goal;
        },
        getMember: () => (user ? { nickname: '대상 별명' } : null),
      },
      isChatInputCommand: () => true,
      isButton: () => false,
    };
  }
  const gauge = (embed) => /`([▰▱]+)`/u.exec(embed.description)?.[1];

  it('registers the same target-level bounds on the unified profile command', () => {
    const command = xpCommands().find((item) => item.name === '프로필');
    expect(command.description).to.equal(XP_KO.profileDescription);
    expect(command.options.map((option) => option.name)).to.deep.equal([
      '대상',
      '목표레벨',
      '기간',
    ]);
    expect(command.options[1]).to.include({
      type: 4,
      required: false,
      min_value: 0,
      max_value: Number.MAX_SAFE_INTEGER,
    });
    expect(command.options[2]).to.include({
      type: 4,
      required: false,
      min_value: 1,
      max_value: 30,
    });
    expect(command.default_member_permissions).to.equal(undefined);
  });

  it('defaults to the caller and the next level, with a within-level rather than lifetime gauge', () => {
    setXp(userId, 1000000);
    const target = store.levelTarget(guildId, userId);
    expect(target).to.deep.equal({
      currentLevel: 5,
      currentXp: 1000,
      targetLevel: 6,
      targetXp: 1199,
      remainingXp: 199,
      progress: 168 / 367,
      completed: false,
    });
    const reply = xpReply(store, interaction(), timestamp);
    expect(reply.embeds[0].title).to.equal('내 별명님의 레벨 목표');
    expect(reply.embeds[0].description)
      .to.include('5레벨')
      .and.to.include('6레벨');
    expect(reply.embeds[0].description).to.include(
      '**현재 경험치:** 1,000 xp · **목표 경험치:** 1,199 xp',
    );
    expect(reply.embeds[0].description).to.include(
      '**남은 경험치:** 199 xp · **진행률:** 45.78%',
    );
    expect(gauge(reply.embeds[0])).to.equal('▰'.repeat(9) + '▱'.repeat(11));
    expect(reply.embeds[0].fields).to.equal(undefined);
    expect(reply.embeds[0].footer.text).to.equal(
      XP_KO.levelTipsText({
        kinds: ['voice', 'chat'],
        voiceMuteReductionPercent: 50,
      }),
    );
    expect(reply.allowedMentions.parse).to.deep.equal([]);
  });

  it('calculates the requested level-5-to-level-10 example for a selected member', () => {
    setXp(userId, 100000);
    setXp(otherId, 1000000);
    const reply = xpReply(
      store,
      interaction(10, { id: otherId, username: '회원' }),
      timestamp,
    );
    const embed = reply.embeds[0];
    expect(embed.title).to.equal('대상 별명님의 레벨 목표');
    expect(embed.description).to.equal(
      `5레벨 \`▰${'▱'.repeat(19)}\` 10레벨\n` +
        '**현재 경험치:** 1,000 xp · **목표 경험치:** 3,332 xp\n' +
        '**남은 경험치:** 2,332 xp · **진행률:** 6.72%',
    );
    expect(store.levelTarget(guildId, otherId, 10).progress).to.equal(
      168 / 2500,
    );
  });

  it('defaults the goal to the next level of the selected member', () => {
    setXp(userId, 1000000);
    setXp(otherId, 2000000);
    const embed = xpReply(store, interaction(null, { id: otherId }), timestamp)
      .embeds[0];
    expect(embed.description).to.include('7레벨').and.to.include('8레벨');
    expect(embed.description).to.include('**목표 경험치:** 2,132 xp');
    expect(embed.description).to.include('**남은 경험치:** 132 xp');
  });

  it('starts fresh members at zero without inserting a member or changing persistent records', () => {
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const target = store.levelTarget(guildId, userId);
    expect(target).to.deep.equal({
      currentLevel: 0,
      currentXp: 0,
      targetLevel: 1,
      targetXp: 32,
      remainingXp: 32,
      progress: 0,
      completed: false,
    });
    const reply = xpReply(store, interaction(), timestamp);
    expect(gauge(reply.embeds[0])).to.equal('▱'.repeat(20));
    expect(reply.embeds[0].description).to.include('**진행률:** 0%');
    expect(store.member(guildId, userId)).to.equal(undefined);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
  });

  for (const goal of [0, 4, 5])
    it(`shows already reached target ${goal} as complete without a negative remainder or zero-span division`, () => {
      setXp(userId, 1000000);
      const target = store.levelTarget(guildId, userId, goal);
      expect(target).to.include({
        currentLevel: 5,
        targetLevel: goal,
        remainingXp: 0,
        progress: 1,
        completed: true,
      });
      const embed = xpReply(store, interaction(goal), timestamp).embeds[0];
      expect(gauge(embed)).to.equal('▰'.repeat(20));
      expect(embed.description).to.include(XP_KO.levelTargetCompleted);
      expect(embed.description).to.include(
        '**남은 경험치:** 0 xp · **진행률:** 100%',
      );
    });

  it('shows level zero as completed for a fresh member', () => {
    const target = store.levelTarget(guildId, userId, 0);
    expect(target).to.include({
      currentLevel: 0,
      currentXp: 0,
      targetLevel: 0,
      targetXp: 0,
      remainingXp: 0,
      progress: 1,
      completed: true,
    });
  });

  it('starts the gauge empty exactly at a level boundary and full exactly at the goal', () => {
    setXp(userId, 832000);
    expect(store.levelTarget(guildId, userId, 10)).to.include({
      currentLevel: 5,
      remainingXp: 2500,
      progress: 0,
      completed: false,
    });
    setXp(userId, 3332000);
    expect(store.levelTarget(guildId, userId, 10)).to.include({
      currentLevel: 10,
      remainingXp: 0,
      progress: 1,
      completed: true,
    });
  });

  it('retains milli-XP calculations while rounding level target display to whole XP', () => {
    setXp(userId, 1000125);
    const target = store.levelTarget(guildId, userId, 10);
    expect(target).to.include({
      currentLevel: 5,
      currentXp: 1000.125,
      remainingXp: 2331.875,
    });
    const description = xpReply(store, interaction(10), timestamp).embeds[0]
      .description;
    expect(description).to.include('**현재 경험치:** 1,000 xp');
    expect(description).to.include('**남은 경험치:** 2,332 xp');
  });

  it('never displays 100% or a full gauge while even one milli-XP remains', () => {
    setXp(userId, 3331999);
    expect(store.levelTarget(guildId, userId, 10)).to.include({
      currentLevel: 9,
      remainingXp: 0.001,
      completed: false,
    });
    const embed = xpReply(store, interaction(10), timestamp).embeds[0];
    expect(embed.description).to.include(
      '**남은 경험치:** 0 xp · **진행률:** 99.99%',
    );
    expect(gauge(embed)).to.equal('▰'.repeat(19) + '▱');
    expect(embed.description).not.to.include(XP_KO.levelTargetCompleted);
  });

  it('uses the configured guild formula for both levels and thresholds', () => {
    setXp(userId, 20250);
    store.updateSettings(
      guildId,
      'activity',
      {
        levelFormula: { quadratic: 2, linear: 3, constant: -1, divisor: 1 },
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(store.levelTarget(guildId, userId, 4)).to.deep.equal({
      currentLevel: 2,
      currentXp: 20.25,
      targetLevel: 4,
      targetXp: 43,
      remainingXp: 22.75,
      progress: 7.25 / 30,
      completed: false,
    });
    expect(store.levelTarget(guildId, userId)).to.include({
      targetLevel: 3,
      targetXp: 26,
      remainingXp: 5.75,
    });
    const embed = xpReply(store, interaction(4), timestamp).embeds[0];
    expect(embed.description).to.include('2레벨').and.to.include('4레벨');
    expect(embed.description).to.include('**진행률:** 24.17%');
  });

  it('does not read member balances or formulas from another guild', () => {
    setXp(userId, 1000000);
    setXp(userId, 10000000, '999999999999999999');
    expect(store.levelTarget(guildId, userId, 10)).to.include({
      currentLevel: 5,
      currentXp: 1000,
    });
  });

  for (const goal of [
    -1,
    1.5,
    '10',
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    it(`rejects invalid goal ${String(goal)} with an explicit localized error code`, () => {
      expect(() => store.levelTarget(guildId, userId, goal)).to.throw(
        XpError,
        'INVALID_LEVEL_TARGET',
      );
    });

  it('rejects both threshold overflow and goals beyond safe milli-XP balance precision', () => {
    for (const goal of [Number.MAX_SAFE_INTEGER, 1000000])
      expect(() => store.levelTarget(guildId, userId, goal)).to.throw(
        XpError,
        'INVALID_LEVEL_TARGET',
      );
    expect(store.levelTarget(guildId, userId, 500000)).to.include({
      targetLevel: 500000,
      targetXp: 8333333333332,
      completed: false,
    });
  });

  it('rejects unreachable goals under a steep custom formula without corrupting XP', () => {
    store.updateSettings(
      guildId,
      'activity',
      {
        levelFormula: {
          quadratic: 1000000,
          linear: 0,
          constant: 0,
          divisor: 1,
        },
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(() => store.levelTarget(guildId, userId, 100000)).to.throw(
      XpError,
      'INVALID_LEVEL_TARGET',
    );
  });

  it('escapes displayed nicknames, suppresses pings and fits the compact Discord payload limits', () => {
    setXp(userId, 1000000);
    const request = interaction(500000);
    request.member.nickname = '@everyone **별명_표시**';
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const reply = xpReply(store, request, timestamp);
    const embed = reply.embeds[0];
    expect(embed.title).to.equal(
      `${escapeMarkdown(request.member.nickname)}님의 레벨 목표`,
    );
    expect(reply.allowedMentions.parse).to.deep.equal([]);
    expect(embed.description.split('\n')).to.have.length(3);
    expect(gauge(embed)).to.have.length(20);
    expect(embed.description.length).to.be.at.most(4096);
    expect(
      embed.title.length + embed.description.length + embed.footer.text.length,
    ).to.be.at.most(6000);
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
  });

  for (const [goal, succeeds] of [
    [10, true],
    [-1, false],
  ])
    it(`routes the public native command with ${succeeds ? 'a level summary' : 'a localized invalid-goal response'}`, async () => {
      setXp(userId, 1000000);
      const request = interaction(goal);
      const responses = [];
      request.deferReply = async function (options) {
        expect(options).to.equal(undefined);
        this.deferred = true;
      };
      request.editReply = async (response) => responses.push(response);
      await handleXpInteraction(request, store, {
        guildId,
        active: true,
        checkpoint() {},
      });
      expect(responses).to.have.length(1);
      if (succeeds) {
        expect(responses[0].embeds[0].description).to.include(
          '**남은 경험치:** 2,332 xp',
        );
        expect(responses[0].allowedMentions.parse).to.deep.equal([]);
      } else {
        expect(responses[0].content).to.equal(
          XP_KO.errors.INVALID_LEVEL_TARGET,
        );
      }
      expect(store.member(guildId, userId).xp_milli).to.equal(1000000);
    });
});
