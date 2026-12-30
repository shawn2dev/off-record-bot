import { expect } from 'chai';
import { describe, it } from 'mocha';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sinon from 'sinon';
import {
  advanceVoice,
  roundXpMilli,
  dayKey,
  levelProgress,
  splitVoiceDays,
  voiceMultiplier,
  xpForLevel,
} from '../src/xp.js';
import { XpStore } from '../src/xp-store.js';
import { XpTracker } from '../src/xp-tracker.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import {
  handleXpInteraction,
  readXpConfig,
  xpCommands,
  xpReply,
} from '../src/xp-bot.js';

describe('XP rules', () => {
  it('rounds monetary milli-XP to whole XP without floating-point boundary errors', () => {
    for (const [value, expected] of [
      [499, 0],
      [500, 1000],
      [501, 1000],
      [1499, 1000],
      [-499, 0],
      [-500, -1000],
      [-1500, -2000],
      [9007199254739500, 9007199254740000],
    ])
      expect(roundXpMilli(value)).to.equal(expected);
    expect(() => roundXpMilli(Number.MAX_SAFE_INTEGER)).to.throw(RangeError);
    expect(() => roundXpMilli(0.5)).to.throw(RangeError);
  });

  it('rounds each completed voice interval consistently across batching and mixed weights', () => {
    const session = {
      updatedAt: 0,
      elapsedMs: 0,
      weightedMs: 0,
      multiplier: 0.5,
    };
    const first = advanceVoice(session, 300000, 1);
    const second = advanceVoice(first.session, 600000, 1);
    expect(first.xpMilli).to.equal(1000);
    expect(advanceVoice(session, 600000, 1).xpMilli).to.equal(
      first.xpMilli + second.xpMilli,
    );
    expect(
      advanceVoice({ ...session, multiplier: 0.499 }, 300000, 1).xpMilli,
    ).to.equal(0);
  });

  it('matches the screenshot cumulative table and integer level boundaries', () => {
    const thresholds = [
      [0, 0],
      [1, 32],
      [2, 132],
      [3, 299],
      [4, 532],
      [5, 832],
      [10, 3332],
      [20, 13332],
      [30, 29999],
      [50, 83332],
      [100, 333332],
    ];
    for (const [level, xp] of thresholds) {
      expect(xpForLevel(level)).to.equal(xp);
    }
    for (let level = 1; level <= 1000; level += 1) {
      const threshold = xpForLevel(level);
      expect(levelProgress(threshold * 1000).level).to.equal(level);
      expect(levelProgress((threshold - 1) * 1000).level).to.equal(level - 1);
      expect(levelProgress(threshold * 1000 - 1).level).to.equal(level - 1);
    }
    expect(levelProgress(0).level).to.equal(0);
    expect(() => levelProgress(-1)).to.throw(RangeError);
  });

  it('matches the screenshot per-level XP requirements', () => {
    const requirements = [
      [1, 32],
      [2, 100],
      [3, 167],
      [4, 233],
      [5, 300],
      [10, 633],
      [20, 1300],
      [30, 1967],
      [50, 3300],
      [100, 6633],
    ];
    for (const [level, xp] of requirements) {
      expect(xpForLevel(level) - xpForLevel(level - 1)).to.equal(xp);
    }
  });

  it('corrects the reported 520 and 588 XP levels without changing XP balances', () => {
    expect(levelProgress(520000)).to.deep.equal({
      xp: 520,
      level: 3,
      nextLevelXp: 532,
      remainingXp: 12,
    });
    expect(levelProgress(588000)).to.deep.equal({
      xp: 588,
      level: 4,
      nextLevelXp: 832,
      remainingXp: 244,
    });
  });

  it('reduces self mute or self deafen once and ignores server mute', () => {
    for (const humans of [1, 2]) {
      expect(
        voiceMultiplier(
          { channelId: 'voice', serverMute: true, serverDeaf: true },
          humans,
        ),
      ).to.equal(1);
      for (const flags of [
        { selfMute: true },
        { selfDeaf: true },
        { selfMute: true, selfDeaf: true },
      ])
        expect(
          voiceMultiplier({ channelId: 'voice', ...flags }, humans),
        ).to.equal(0.5);
    }
    expect(voiceMultiplier({ channelId: 'voice' }, 0)).to.equal(0);
    expect(voiceMultiplier({ channelId: null }, 1)).to.equal(0);
  });

  it('settles mute transitions without applying the final state retroactively', () => {
    let session = { updatedAt: 0, elapsedMs: 0, weightedMs: 0, multiplier: 1 };
    let result = advanceVoice(session, 120000);
    expect(result.xpMilli).to.equal(0);
    session = { ...result.session, multiplier: 0.5 };
    result = advanceVoice(session, 300000);
    expect(result.xpMilli).to.equal(14000);
    expect(result.session.elapsedMs).to.equal(0);
    expect(advanceVoice(result.session, 600000).xpMilli).to.equal(10000);
  });

  it('keeps partial intervals and handles multiple complete intervals', () => {
    const initial = {
      updatedAt: 0,
      elapsedMs: 0,
      weightedMs: 0,
      multiplier: 1,
    };
    const partial = advanceVoice(initial, 60000);
    expect(partial.xpMilli).to.equal(0);
    expect(advanceVoice(partial.session, 900000).xpMilli).to.equal(60000);
    expect(advanceVoice(partial.session, 30000).session).to.deep.equal(
      partial.session,
    );
  });

  it('uses Korean calendar days and splits voice time across midnight', () => {
    const start = Date.parse('2026-11-23T14:59:00Z');
    const end = Date.parse('2026-11-23T15:01:00Z');
    expect(dayKey(start)).to.equal('2026-11-23');
    expect(dayKey(end)).to.equal('2026-11-24');
    expect(splitVoiceDays(start, end)).to.deep.equal([
      { day: '2026-11-23', durationMs: 60000 },
      { day: '2026-11-24', durationMs: 60000 },
    ]);
  });
});

describe('XP gateway tracking', () => {
  function withTracker(action) {
    const store = new XpStore(':memory:');
    const guild = {
      id: 'guild',
      afkChannelId: 'afk',
      voiceStates: { cache: new Map() },
    };
    const tracker = new XpTracker(store, guild.id);
    function state(userId, channelId, flags = {}) {
      const value = {
        id: userId,
        guild,
        channelId,
        member: { user: { bot: false } },
        ...flags,
      };
      if (channelId) guild.voiceStates.cache.set(userId, value);
      else guild.voiceStates.cache.delete(userId);
      return value;
    }
    try {
      action({ store, guild, tracker, state });
    } finally {
      store.close();
    }
  }

  it('continues paying the remaining member normally when a human leaves voice', () => {
    withTracker(({ store, guild, tracker, state }) => {
      state('first', 'voice');
      const previous = state('second', 'voice');
      tracker.start(guild, ['first', 'second'], 0);
      tracker.voice(previous, state('second', null), 120000);
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'first')).to.include({
        xp: 20,
        voiceMs: 300000,
      });
      expect(store.profile('guild', 'second')).to.include({
        xp: 0,
        voiceMs: 120000,
      });
    });
  });

  it('pays solo intervals across joins, leaves and mute changes without resetting progress or paying disconnected time', () => {
    withTracker(({ store, guild, tracker, state }) => {
      const first = state('first', 'voice');
      tracker.start(guild, ['first', 'second'], 0);
      const second = state('second', 'voice');
      tracker.voice({ channelId: null }, second, 60000);
      tracker.voice(second, state('second', null), 120000);
      const muted = state('first', 'voice', { selfMute: true });
      tracker.voice(first, muted, 180000);
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'first')).to.include({
        xp: 16,
        voiceMs: 300000,
      });
      tracker.voice(muted, state('first', null), 420000);
      tracker.checkpoint(600000);
      expect(store.profile('guild', 'first')).to.include({
        xp: 16,
        voiceMs: 420000,
      });
      expect(store.session('guild', 'first')).to.equal(undefined);
      expect(store.profile('guild', 'second')).to.include({
        xp: 0,
        voiceMs: 60000,
      });
    });
  });

  it('applies self flags prospectively while ignoring server mute and server deafen', () => {
    withTracker(({ store, guild, tracker, state }) => {
      const previous = state('first', 'voice', {
        serverMute: true,
        serverDeaf: true,
      });
      state('second', 'voice');
      tracker.start(guild, ['first', 'second'], 0);
      tracker.voice(
        previous,
        state('first', 'voice', { selfMute: true, selfDeaf: true }),
        120000,
      );
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'first').xp).to.equal(14);
      expect(store.profile('guild', 'second').xp).to.equal(20);
    });
  });

  it('pays humans in every voice channel including solo and server AFK channels, but not bots', () => {
    withTracker(({ store, guild, tracker, state }) => {
      state('solo', 'voice');
      state('bot', 'voice', { member: { user: { bot: true } } });
      state('afk-first', 'afk');
      state('afk-second', 'afk');
      state('private', 'private');
      state('afk-muted', 'afk', { selfMute: true });
      tracker.start(
        guild,
        ['solo', 'bot', 'afk-first', 'afk-second', 'private', 'afk-muted'],
        0,
      );
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'solo').xp).to.equal(20);
      for (const userId of ['afk-first', 'afk-second', 'private'])
        expect(store.profile('guild', userId).xp).to.equal(20);
      expect(store.profile('guild', 'afk-muted').xp).to.equal(10);
      expect(store.profile('guild', 'bot').xp).to.equal(0);
      expect(store.session('guild', 'bot')).to.equal(undefined);
    });
  });

  it('preserves partial intervals and self-mute weighting when moving through AFK and private channels', () => {
    withTracker(({ store, guild, tracker, state }) => {
      const first = state('solo', 'voice');
      tracker.start(guild, ['solo'], 0);
      const afk = state('solo', 'afk', { selfMute: true });
      tracker.voice(first, afk, 120000);
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'solo').xp).to.equal(14);
      const privateState = state('solo', 'private');
      tracker.voice(afk, privateState, 420000);
      tracker.checkpoint(600000);
      expect(store.profile('guild', 'solo').xp).to.equal(30);
      tracker.voice(privateState, state('solo', null), 620000);
      tracker.checkpoint(720000);
      expect(store.profile('guild', 'solo')).to.include({
        xp: 30,
        voiceMs: 620000,
      });
    });
  });

  it('filters other guilds, bots, webhooks and suspended message events', () => {
    withTracker(({ store, guild, tracker }) => {
      const message = {
        id: 'message',
        guildId: 'guild',
        author: { id: 'user', bot: false },
      };
      expect(tracker.message(message, 0)).to.equal(0);
      tracker.start(guild, ['user'], 0);
      expect(tracker.message({ ...message, guildId: 'other' }, 0)).to.equal(0);
      expect(
        tracker.message({ ...message, author: { id: 'bot', bot: true } }, 0),
      ).to.equal(0);
      expect(tracker.message({ ...message, webhookId: 'webhook' }, 0)).to.equal(
        0,
      );
      expect(tracker.message(message, 0)).to.equal(4000);
      expect(store.profile('guild', 'user').messages).to.equal(1);
    });
  });

  it('discards offline time and reconciles members absent after reconnection', () => {
    withTracker(({ store, guild, tracker, state }) => {
      state('first', 'voice');
      state('second', 'voice');
      tracker.start(guild, ['first', 'second'], 0);
      store.message('guild', 'departed', 'message', 0);
      tracker.checkpoint(300000);
      tracker.suspend();
      tracker.checkpoint(86400000);
      expect(store.profile('guild', 'first').xp).to.equal(20);
      tracker.start(guild, ['first', 'second'], 86400000);
      expect(store.profile('guild', 'departed')).to.include({
        xp: 0,
        rank: null,
      });
      tracker.checkpoint(86700000);
      expect(store.profile('guild', 'first')).to.include({
        xp: 40,
        voiceMs: 600000,
      });
    });
  });

  it('resets departing members while continuing normal voice rewards for the remaining member', () => {
    withTracker(({ store, guild, tracker, state }) => {
      const first = state('first', 'voice');
      state('second', 'voice');
      tracker.start(guild, ['first', 'second'], 0);
      store.attendance('guild', 'first', 0);
      tracker.leave({ id: 'first', guild, user: first.member.user }, 120000);
      tracker.checkpoint(300000);
      expect(store.profile('guild', 'first')).to.include({ xp: 0, rank: null });
      expect(store.profile('guild', 'second').xp).to.equal(20);
    });
  });
});

describe('XP commands and configuration', () => {
  function mockInteraction(commandName = XP_KO.rankCommand) {
    const responses = { deferred: [], edited: [], immediate: [] };
    return {
      commandName,
      guildId: 'guild',
      user: { id: 'user', username: 'Tester' },
      options: { getUser: () => null, getInteger: () => null },
      isChatInputCommand: () => true,
      responses,
      async deferReply(options = {}) {
        responses.deferred.push(options);
        this.deferred = true;
      },
      async editReply(response) {
        responses.edited.push(response);
      },
      async reply(response) {
        responses.immediate.push(response);
      },
    };
  }

  it('publishes every XP command without ephemeral flags', async () => {
    const store = new XpStore(':memory:');
    const tracker = { guildId: 'guild', active: true, checkpoint: () => {} };
    try {
      for (const commandName of [
        XP_KO.rankCommand,
        XP_KO.levelCommand,
        XP_KO.leaderboardCommand,
        XP_KO.statsCommand,
        XP_KO.attendanceCommand,
      ]) {
        const interaction = mockInteraction(commandName);
        await handleXpInteraction(interaction, store, tracker);
        expect(interaction.responses.deferred).to.deep.equal([{}]);
        expect(interaction.responses.edited).to.have.length(1);
        expect(interaction.responses.edited[0]).not.to.have.property('flags');
        expect(interaction.responses.edited[0]).not.to.have.property(
          'ephemeral',
        );
        expect(
          interaction.responses.edited[0].allowedMentions.parse,
        ).to.deep.equal([]);
      }
    } finally {
      store.close();
    }
  });

  it('publishes unavailable-tracking responses in the channel', async () => {
    for (const active of [true, false]) {
      const interaction = mockInteraction();
      const tracker = { guildId: active ? 'other' : 'guild', active };
      await handleXpInteraction(interaction, null, tracker);
      expect(interaction.responses.deferred).to.deep.equal([{}]);
      expect(interaction.responses.edited).to.deep.equal([
        XP_KO.trackingUnavailable,
      ]);
    }
  });

  it('publishes errors before and after deferring without ephemeral flags', async () => {
    const errorLog = sinon.stub(console, 'error');
    try {
      for (const deferFails of [true, false]) {
        const interaction = mockInteraction();
        if (deferFails)
          interaction.deferReply = async () => {
            throw new Error('Deferral failed.');
          };
        const tracker = {
          guildId: 'guild',
          active: true,
          checkpoint: () => {
            throw new Error('Checkpoint failed.');
          },
        };
        await handleXpInteraction(interaction, null, tracker);
        const responses = deferFails
          ? interaction.responses.immediate
          : interaction.responses.edited;
        expect(responses).to.deep.equal([{ content: XP_KO.commandFailure }]);
      }
    } finally {
      errorLog.restore();
    }
  });

  it('validates independent XP credentials without applying legacy channel exclusions', () => {
    const environment = {
      XP_DISCORD_TOKEN: 'test-only',
      XP_APPLICATION_ID: '123456789012345678',
      XP_GUILD_ID: '234567890123456789',
      XP_OWNER_ID: '999999999999999999',
      XP_EXCLUDED_CHANNEL_IDS: '345678901234567890, 456789012345678901',
    };
    expect(readXpConfig(environment)).to.include({
      guildId: environment.XP_GUILD_ID,
      databasePath: 'storage/xp.sqlite',
      nicknamePaused: false,
    });
    expect(
      readXpConfig({ ...environment, XP_NICKNAME_PAUSED: 'true' })
        .nicknamePaused,
    ).to.equal(true);
    expect(
      readXpConfig({ ...environment, XP_NICKNAME_PAUSED: 'false' })
        .nicknamePaused,
    ).to.equal(false);
    expect(() =>
      readXpConfig({ ...environment, XP_NICKNAME_PAUSED: 'yes' }),
    ).to.throw('XP_NICKNAME_PAUSED');
    expect(readXpConfig(environment)).not.to.have.property(
      'excludedChannelIds',
    );
    expect(() =>
      readXpConfig({ ...environment, XP_DISCORD_TOKEN: 'replace-me' }),
    ).to.throw('XP_DISCORD_TOKEN');
    expect(() => readXpConfig({ ...environment, XP_GUILD_ID: '' })).to.throw(
      'XP_GUILD_ID',
    );
    for (const ownerId of [undefined, '', 'replace-me', 'invalid'])
      expect(() =>
        readXpConfig({ ...environment, XP_OWNER_ID: ownerId }),
      ).to.throw('XP_OWNER_ID');
    expect(
      readXpConfig({ ...environment, XP_EXCLUDED_CHANNEL_IDS: 'invalid' }),
    ).not.to.have.property('excludedChannelIds');
  });

  it('registers Korean XP and economy commands with a bounded activity window', () => {
    const commands = xpCommands();
    expect(commands.map((command) => command.name)).to.deep.equal([
      '프로필',
      '순위',
      '통계',
      '출석',
      '대시보드',
      '카지노금지',
      '상점',
      '내구매',
      '경험치선물',
      '경험치추가',
      '경험치제거',
      '경험치추첨',
      '슬롯',
      '돌림판',
      '홀짝',
      '주사위',
      '가위바위보',
      '갠역관리',
      '경고',
      '경고차감',
      '추방',
      '차단',
      '제재기록',
      '타임아웃',
    ]);
    for (const command of commands) {
      expect(command.description).to.match(/[가-힣]/u);
      expect(command.description.replace('(Admin)', '')).not.to.match(
        /[A-Za-z]/,
      );
      for (const option of command.options ?? []) {
        expect([
          '대상',
          '목표',
          '목표레벨',
          '기간',
          '전체',
          '경험치',
          '사유',
          '개수',
          '인원',
          '대상역할',
          '역할',
          '선택',
          '옵션',
          '시간',
          '종류',
          '최소레벨',
          '최고레벨',
          '경험치차감',
          '참여버튼',
        ]).to.include(option.name);
        expect(option.description).to.match(/[가-힣]/u);
        expect(option.description).not.to.match(/[A-Za-z]/);
      }
    }
    const days = commands
      .find((command) => command.name === XP_KO.statsCommand)
      .options.find((option) => option.name === XP_KO.daysOption);
    expect(days).to.include({ min_value: 1, max_value: 30 });
  });

  it('marks only admin-restricted commands and makes adjustment reasons optional', () => {
    const commands = xpCommands();
    const administrative = [XP_KO.addCommand, XP_KO.removeCommand];
    expect(
      commands
        .filter((command) => command.description.includes('(Admin)'))
        .map((command) => command.name),
    ).to.deep.equal(administrative);
    for (const command of commands) {
      expect(command.description.length).to.be.at.most(100);
      if (![XP_KO.addCommand, XP_KO.removeCommand].includes(command.name))
        continue;
      expect(
        command.options.find((option) => option.name === XP_KO.reasonOption),
      ).to.include({ required: false, max_length: 500 });
      for (const name of [XP_KO.memberOption, XP_KO.amountOption]) {
        expect(
          command.options.find((option) => option.name === name).required,
        ).to.equal(true);
      }
    }
  });

  it('renders Korean display states with the fixed xp unit even for English Discord clients', () => {
    const store = new XpStore(':memory:');
    try {
      const responses = [];
      for (const commandName of [
        XP_KO.rankCommand,
        XP_KO.levelCommand,
        XP_KO.leaderboardCommand,
        XP_KO.statsCommand,
        XP_KO.attendanceCommand,
        XP_KO.attendanceCommand,
        XP_KO.rankCommand,
        XP_KO.leaderboardCommand,
      ]) {
        const interaction = {
          ...mockInteraction(commandName),
          locale: 'en-US',
        };
        responses.push(xpReply(store, interaction, 0));
      }
      const text = responses
        .flatMap((response) => [
          response.content,
          ...(response.embeds ?? []).flatMap((embed) => [
            embed.title,
            embed.description,
            ...(embed.fields ?? []).flatMap((field) => [
              field.name,
              field.value,
            ]),
          ]),
        ])
        .filter((value) => typeof value === 'string')
        .join('\n')
        .replaceAll('Tester', '')
        .replace(/<@[^>]+>/g, '');
      expect(text).to.match(/[가-힣]/u);
      expect(
        text.replace(/\d+(?:\.\d+)? xp\b/g, '').replace(/\b(?:PVE|PVP)\b/g, ''),
      ).not.to.match(/[A-Za-z]/);
      expect(text).to.include('순위 없음');
      expect(text).to.include('아직 기록된 활동이 없습니다.');
      expect(text).to.include('오늘은 이미 출석했습니다.');
      for (const [key, value] of Object.entries(XP_KO)) {
        if (typeof value !== 'string') continue;
        if (key === 'xpUnit') {
          expect(value).to.equal('xp');
          continue;
        }
        if (key === 'gameRecordsPveLabel' || key === 'gameRecordsPvpLabel') {
          expect(value).to.equal(key === 'gameRecordsPveLabel' ? 'PVE' : 'PVP');
          continue;
        }
        if (key === 'gameRecordsDivider') {
          expect(value).to.equal('─'.repeat(24));
          continue;
        }
        expect(value).to.match(/[가-힣]/u);
        const localized =
          key === 'adjustDescription' ? value.replace('(Admin)', '') : value;
        expect(localized).not.to.match(/[A-Za-z]/);
      }
    } finally {
      store.close();
    }
  });

  it('reads Korean option names and preserves user-provided display names', () => {
    const store = new XpStore(':memory:');
    const requestedOptions = [];
    const interaction = mockInteraction();
    interaction.options = {
      getUser: (name) => {
        requestedOptions.push(name);
        return { id: 'other', username: 'Other', globalName: 'Display Name' };
      },
      getInteger: (name) => {
        requestedOptions.push(name);
        return 30;
      },
    };
    try {
      store.message('guild', 'other', 'message', 0);
      const profile = xpReply(store, interaction, 0);
      expect(profile.embeds[0].title).to.equal('Display Name님의 활동 정보');
      const stats = xpReply(
        store,
        { ...interaction, commandName: XP_KO.statsCommand },
        0,
      );
      expect(stats.embeds[0].title).to.equal(
        'Display Name 활동 통계: 최근 30일',
      );
      expect(stats.embeds[0].description).to.include('**메시지 수:** 1');
      expect(requestedOptions).to.deep.equal(['대상', '기간', '대상']);
    } finally {
      store.close();
    }
  });

  it('renders balances and attendance without mentions or direct messages', () => {
    const store = new XpStore(':memory:');
    const interaction = {
      commandName: XP_KO.attendanceCommand,
      guildId: 'guild',
      user: { id: 'user', username: 'Tester' },
      options: { getUser: () => null, getInteger: () => null },
    };
    try {
      expect(xpReply(store, interaction, 0).content).to.include('500 xp');
      expect(xpReply(store, interaction, 0).content).to.equal(
        XP_KO.attendanceAlready,
      );
      const rank = xpReply(
        store,
        { ...interaction, commandName: XP_KO.rankCommand },
        0,
      );
      expect(rank.embeds[0].description).to.include('**경험치:** 500 xp');
      expect(rank.allowedMentions.parse).to.deep.equal([]);
      const stats = xpReply(
        store,
        { ...interaction, commandName: XP_KO.statsCommand },
        0,
      );
      expect(stats.embeds[0].description).to.include('**획득 경험치:** 500 xp');
      const leaderboard = xpReply(
        store,
        { ...interaction, commandName: XP_KO.leaderboardCommand },
        0,
      );
      expect(leaderboard.embeds[0].description).to.include('경험치 500 xp');
      expect(() =>
        xpReply(store, { ...interaction, commandName: 'gift' }, 0),
      ).to.throw('Unknown');
    } finally {
      store.close();
    }
  });
});

describe('Experience display terminology', () => {
  it('uses experience labels and lowercase xp throughout native command metadata and fixed messages', () => {
    const strings = (value) =>
      Object.values(value).flatMap((item) =>
        typeof item === 'string'
          ? [item]
          : item && typeof item === 'object'
            ? strings(item)
            : [],
      );
    const commands = xpCommands();
    for (const text of [...strings(XP_KO), ...strings(commands)]) {
      expect(text).not.to.match(
        /\bXP\b|잔액|금액|가격|수수료|환불|손익|원금|배당|베팅|당첨금/,
      );
    }
    expect(XP_KO.priceLabel).to.equal('필요 경험치');
    expect(XP_KO.afterBalanceLabel).to.equal('구매 후 예상 경험치');
    const amounts = commands.flatMap(
      (command) =>
        command.options?.filter((option) => option.name === '경험치') ?? [],
    );
    expect(amounts).to.have.length(8);
    expect(amounts.filter((option) => option.type === 4)).to.have.length(2);
    expect(amounts.filter((option) => option.type === 3)).to.have.length(6);
    for (const option of amounts) {
      expect(option.required).to.equal(true);
      expect(option).to.include(
        option.type === 4
          ? {
              min_value: 1,
              max_value: 1000000000,
              description: XP_KO.amountDescription,
            }
          : {
              min_length: 1,
              max_length: 32,
              description: XP_KO.allInAmountDescription,
            },
      );
    }
    for (const value of [0, 1, 0.001, -1, 1000000000])
      expect(XP_KO.xpValue(value)).to.equal(
        `${new Intl.NumberFormat('ko-KR').format(Math.round(value))} xp`,
      );
  });

  it('rounds every XP formatter consistently without signed zero or lost rate precision', () => {
    for (const [value, expected] of [
      [0.001, '0 xp'],
      [0.499, '0 xp'],
      [0.5, '1 xp'],
      [1.5, '2 xp'],
      [-0.001, '0 xp'],
      [-0.5, '0 xp'],
      [-1.5, '-1 xp'],
      [-1.501, '-2 xp'],
      [1234.5, '1,235 xp'],
    ]) {
      expect(XP_KO.xpValue(value)).to.equal(expected);
      expect(XP_KO.pvpXpValue(value)).to.equal(expected);
      expect(XP_KO.shopOptionPrice(value)).to.equal(expected.replace(' ', ''));
    }
    for (const value of [undefined, null, NaN, Infinity, -Infinity, '1']) {
      expect(() => XP_KO.xpValue(value)).to.throw(TypeError);
      expect(() => XP_KO.pvpXpValue(value)).to.throw(TypeError);
    }
    expect(XP_KO.pvpNet('user', 0.49)).to.equal('<@user> 0 xp');
    const record = XP_KO.gameRecordValue({
      roundCount: 1,
      wageredXp: 1,
      netXp: 0.49,
      profitRate: 49,
    });
    expect(record).to.include('**순이익:** 0 xp');
    expect(record).to.include('**이익률:** +49%');
  });

  it('groups XP, levels, counts, ranks and durations without changing IDs or decimal precision', () => {
    expect(XP_KO.xpValue(1234567.6)).to.equal('1,234,568 xp');
    expect(XP_KO.xpValue(-1234.6)).to.equal('-1,235 xp');
    expect(XP_KO.numberValue(1234567.89123)).to.equal('1,234,567.89123');
    expect(XP_KO.numberValue(-0)).to.equal('0');
    expect(() => XP_KO.numberValue(Infinity)).to.throw(TypeError);
    expect(
      XP_KO.levelTargetGauge({
        currentLevel: 1234,
        targetLevel: 2345,
        progress: 0,
        completed: false,
      }),
    ).to.equal(`1,234레벨 \`${'▱'.repeat(20)}\` 2,345레벨`);
    expect(XP_KO.rankValue(1234)).to.equal('1,234위');
    expect(XP_KO.attendanceCount(12345, 1234)).to.equal('12,345일 · 1,234위');
    expect(XP_KO.voiceTime(1234.5 * 3600000)).to.equal('1,234.50시간');
    const member = {
      rank: 1234,
      userId: '123456789012345678',
      xp: 1234567,
      level: 2345,
    };
    expect(XP_KO.leaderboardEntry(member)).to.equal(
      '1,234위 <@123456789012345678> | 경험치 1,234,567 xp | 레벨 2,345',
    );
    expect(XP_KO.orderResult({ id: 1234567, state: 'completed' })).to.equal(
      '주문 #1234567 · 구매 완료',
    );
  });

  it('groups profile and activity statistic fields while preserving member names', () => {
    const store = {
      profile: () => ({
        xp: 1234567,
        level: 1234,
        rank: 2345,
        remainingXp: 10000,
        messages: 1234567,
        voiceMs: 1234.5 * 3600000,
      }),
      stats: () => ({
        messages: 1234567,
        voiceMs: 1234.5 * 3600000,
        earnedXp: 10000,
        participants: 2345,
      }),
    };
    const user = { id: '123456789012345678', username: '회원1234' };
    const interaction = {
      guildId: 'guild',
      user,
      member: { nickname: '회원1234' },
      commandName: XP_KO.rankCommand,
      options: {
        getUser: () => null,
        getInteger: () => 7,
        getMember: () => ({ nickname: '회원1234' }),
      },
    };
    const profile = xpReply(store, interaction, 0).embeds[0];
    expect(profile.title).to.equal('회원1234님의 활동 정보');
    for (const value of [
      '1,234,567 xp',
      '1,234',
      '2,345위',
      '10,000 xp',
      '1,234.50시간',
    ])
      expect(profile.description).to.include(value);
    const stats = xpReply(
      store,
      {
        ...interaction,
        commandName: XP_KO.statsCommand,
        options: { ...interaction.options, getUser: () => user },
      },
      0,
    ).embeds[0];
    for (const value of ['1,234,567', '2,345', '10,000 xp', '1,234.50시간'])
      expect(stats.description).to.include(value);
  });

  it('preserves quantities, gross game results and user-written names, product titles and reasons', () => {
    const displayName = '금액 XP 이름';
    expect(
      XP_KO.giftResult({
        userId: '222222222222222222',
        displayName,
        amountXp: 101,
        feeXp: 15,
        feePercent: 15,
        receivedXp: 86,
      }),
    ).to.equal(
      '### <@222222222222222222>님에게 86xp를 선물했습니다. (보낸 101xp · 수수료(15%) 차감 15xp)',
    );
    const reason = '잔액 가격 XP 사유';
    expect(
      XP_KO.adjustResult({
        displayName,
        operation: 'remove',
        amountXp: 101,
        reason,
      }),
    ).to.include(`101 xp · 사유: ${reason}`);
    expect(
      XP_KO.orderEntry({
        id: 42,
        product: { title: '가격 XP 상품' },
        amountXp: 100,
        state: 'refunded',
      }),
    ).to.equal('#42 가격 XP 상품 · 100 xp · 경험치 반환 완료');
    const game = XP_KO.gameResult({
      outcome: 'lose',
      amountXp: 101,
      payoutXp: 0,
      netXp: -101,
      rtp: 94,
      profile: { xp: 899 },
    });
    expect(game).to.include(
      '참여 경험치 101 xp · 획득 경험치(사용분 포함) 0 xp · 경험치 변동 -101 xp',
    );
    expect(game).to.include('지급률 94% · 보유 경험치 899 xp');
    expect(
      XP_KO.raffleResult({
        totalXp: 0.002,
        winners: [{ displayName, amountXp: 0.002 }],
      }),
    ).to.include(`${displayName} · 0 xp`);
  });
});

describe('XP storage', () => {
  function withStore(action) {
    const store = new XpStore(':memory:');
    try {
      action(store);
    } finally {
      store.close();
    }
  }

  it('deduplicates messages while counting messages during cooldown', () => {
    withStore((store) => {
      expect(store.message('guild', 'user', 'first', 0)).to.equal(4000);
      expect(store.message('guild', 'user', 'first', 5000)).to.equal(0);
      expect(store.message('guild', 'user', 'second', 500)).to.equal(0);
      expect(store.message('guild', 'user', 'third', 1000)).to.equal(4000);
      expect(store.profile('guild', 'user')).to.include({
        xp: 8,
        messages: 3,
        level: 0,
      });
    });
  });

  it('awards attendance once per Korean calendar day, even after leaving', () => {
    withStore((store) => {
      const timestamp = Date.parse('2026-11-23T14:59:00Z');
      expect(store.attendance('guild', 'user', timestamp)).to.equal(true);
      expect(store.attendance('guild', 'user', timestamp)).to.equal(false);
      store.leave('guild', 'user', timestamp);
      expect(store.profile('guild', 'user')).to.include({ xp: 0, rank: null });
      expect(store.attendance('guild', 'user', timestamp)).to.equal(false);
      store.activate('guild', 'user', timestamp + 1);
      expect(store.attendance('guild', 'user', timestamp + 60000)).to.equal(
        true,
      );
    });
  });

  it('accounts for mute transitions and discards incomplete intervals on voice departure', () => {
    withStore((store) => {
      store.voice('guild', 'user', 'channel', 1, 0);
      store.voice('guild', 'user', 'channel', 0.5, 120000);
      store.checkpoint(300000);
      expect(store.profile('guild', 'user')).to.include({
        xp: 14,
        voiceMs: 300000,
      });
      store.voice('guild', 'user', null, 0, 360000);
      expect(store.profile('guild', 'user')).to.include({
        xp: 14,
        voiceMs: 360000,
      });
      store.checkpoint(900000);
      expect(store.profile('guild', 'user').voiceMs).to.equal(360000);
    });
  });

  it('isolates guilds, ranks active users, and aggregates bounded daily statistics', () => {
    withStore((store) => {
      store.message('guild', 'first', 'one', 0);
      store.message('guild', 'second', 'two', 0);
      store.attendance('guild', 'second', 0);
      store.attendance('other', 'first', 0);
      expect(store.profile('guild', 'first').rank).to.equal(2);
      expect(
        store.leaderboard('guild').map((member) => member.userId),
      ).to.deep.equal(['second', 'first']);
      expect(store.stats('guild', null, 7, 0)).to.include({
        messages: 2,
        earnedXp: 508,
        participants: 2,
      });
      expect(() => store.stats('guild', null, 31, 0)).to.throw(RangeError);
      store.leave('guild', 'second', 0);
      expect(store.profile('guild', 'first').rank).to.equal(1);
    });
  });

  it('persists balances across restarts without awarding offline voice time', () => {
    const directory = mkdtempSync(join(tmpdir(), 'xp-test-'));
    try {
      const filename = join(directory, 'xp.sqlite');
      let store = new XpStore(filename);
      store.message('guild', 'user', 'message', 0);
      store.voice('guild', 'user', 'channel', 1, 0);
      store.checkpoint(300000);
      store.close();
      store = new XpStore(filename);
      try {
        store.resetVoice();
        store.checkpoint(86400000);
        expect(store.profile('guild', 'user')).to.include({
          xp: 24,
          voiceMs: 300000,
        });
        expect(store.message('guild', 'user', 'message', 86400000)).to.equal(0);
      } finally {
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
