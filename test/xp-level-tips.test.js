import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { EmbedBuilder } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpTracker } from '../src/xp-tracker.js';
import { XP_GAMES } from '../src/xp-games.js';
import { defaultXpSettings, XP_OWNER_ID } from '../src/xp-settings.js';
import { dayKey, statsPeriod } from '../src/xp.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { handleXpInteraction, xpReply } from '../src/xp-bot.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const otherId = '333333333333333333';
const otherGuild = '444444444444444444';
const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
const day = dayKey(timestamp);

describe('Daily level-up tips', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
  });
  afterEach(() => {
    sinon.restore();
    store.close();
  });

  function activity(
    messages,
    voiceMs,
    user = userId,
    date = day,
    guild = guildId,
  ) {
    store.daily(guild, user, date, 0, messages, voiceMs);
  }
  function rounds(count, at = timestamp, user = userId, guild = guildId) {
    const insert = store.database.prepare(`
      INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,
        settings_version,snapshot_json,generation,created_at)
      VALUES(?,?,?,?,?,'legacy',0,'{}',1,?)
    `);
    for (let index = 0; index < count; index += 1)
      insert.run(guild, user, XP_GAMES[index % XP_GAMES.length], 100, 0, at);
  }
  function request(user = null) {
    return {
      guildId,
      commandName: XP_KO.levelCommand,
      user: { id: userId, username: '본인' },
      options: { getInteger: () => null, getUser: () => user },
      isChatInputCommand: () => true,
      isButton: () => false,
    };
  }
  const text = (kinds, reduction = 50) =>
    XP_KO.levelTipsText({ kinds, voiceMuteReductionPercent: reduction });

  for (const casino of [false, true])
    for (const voice of [false, true])
      for (const chat of [false, true])
        it(`includes every matching tip in order: casino=${casino}, voice=${voice}, chat=${chat}`, () => {
          rounds(casino ? 10 : 9);
          activity(chat ? 50 : 51, voice ? 3600000 : 3600001);
          const expected = [
            ...(casino ? ['casino'] : []),
            ...(voice ? ['voice'] : []),
            ...(chat ? ['chat'] : []),
          ];
          if (!expected.length) expected.push('steady');
          const before = store.database
            .prepare('SELECT total_changes() AS n')
            .get().n;
          expect(store.levelTips(guildId, userId, timestamp)).to.deep.equal({
            kinds: expected,
            voiceMuteReductionPercent: 50,
            settings: defaultXpSettings('activity').levelTips,
          });
          const reply = xpReply(store, request(), timestamp);
          expect(reply.embeds[0].footer.text).to.equal(text(expected));
          expect(reply.embeds[0].footer.text.split('\n')).to.have.length(
            expected.length,
          );
          expect(
            store.database.prepare('SELECT total_changes() AS n').get().n,
          ).to.equal(before);
        });

  it('uses configured daily thresholds, all custom copy and the actual mute reduction', () => {
    rounds(3);
    activity(5, 60000);
    store.updateSettings(
      guildId,
      'activity',
      {
        voiceMuteReductionPercent: 25,
        levelTips: {
          casinoMinPlays: 3,
          voiceMaxMinutes: 1,
          chatMaxMessages: 5,
          casinoText: '카지노를 쉬어 봐요.',
          voiceText: '음챗도 해 봐요. 음소거 감소율은 {감소율}%예요.',
          chatText: '채팅도 해 봐요.',
          steadyText: '꾸준함이 최고예요.',
        },
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      '카지노를 쉬어 봐요.\n음챗도 해 봐요. 음소거 감소율은 25%예요.\n채팅도 해 봐요.',
    );
    store.updateSettings(
      guildId,
      'activity',
      {
        levelTips: {
          casinoMinPlays: 4,
          voiceMaxMinutes: 0,
          chatMaxMessages: 4,
        },
      },
      1,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      '꾸준함이 최고예요.',
    );
  });

  it('normalizes legacy tip settings without rewriting data and rejects invalid configurable thresholds or copy', () => {
    const legacy = defaultXpSettings('activity');
    delete legacy.levelTips;
    store.database
      .prepare('INSERT INTO xp_settings VALUES (?,?,?,?,?,?)')
      .run(
        guildId,
        'activity',
        7,
        JSON.stringify(legacy),
        timestamp,
        XP_OWNER_ID,
      );
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    expect(store.settings(guildId, 'activity').value.levelTips).to.deep.equal(
      defaultXpSettings('activity').levelTips,
    );
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
    for (const levelTips of [
      null,
      [],
      { casinoMinPlays: 0 },
      { casinoMinPlays: 10001 },
      { casinoMinPlays: 1.5 },
      { voiceMaxMinutes: -1 },
      { voiceMaxMinutes: 1441 },
      { chatMaxMessages: '50' },
      { chatMaxMessages: 1000001 },
      { casinoText: ' ' },
      { voiceText: 'x'.repeat(301) },
      { chatText: 4 },
      { voiceText: '{unknown}' },
      { muteText: 'Removed separate warning.' },
      { casinoText: '{감소율}' },
      { unknown: 1 },
    ])
      expect(() =>
        store.updateSettings(
          guildId,
          'activity',
          { levelTips },
          7,
          { userId: XP_OWNER_ID, roleIds: [] },
          timestamp,
        ),
      ).to.throw('INVALID_SETTINGS');
  });

  it('renders only the editable voice template and replaces every reduction placeholder', () => {
    activity(51, 0);
    store.updateSettings(
      guildId,
      'activity',
      {
        voiceMuteReductionPercent: 0,
        levelTips: {
          voiceText: '음챗도 즐겨 봐요. 감소율 {감소율}% / {감소율}%.',
        },
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      '음챗도 즐겨 봐요. 감소율 0% / 0%.',
    );
    store.updateSettings(
      guildId,
      'activity',
      { levelTips: { voiceText: '음챗도 즐겨 봐요.' } },
      1,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      '음챗도 즐겨 봐요.',
    );
  });

  it('keeps the combined configured footer below Discord limits without changing balances or live voice rewards', () => {
    store.activate(guildId, userId, timestamp - 600000);
    store.voice(guildId, userId, 'voice', 1, timestamp - 300000);
    rounds(10);
    const before = store.profile(guildId, userId);
    store.updateSettings(
      guildId,
      'activity',
      {
        levelTips: Object.fromEntries(
          ['casinoText', 'voiceText', 'chatText', 'steadyText'].map((key) => [
            key,
            '가'.repeat(300),
          ]),
        ),
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(store.profile(guildId, userId)).to.deep.equal(before);
    const embed = xpReply(store, request(), timestamp).embeds[0];
    expect(embed.footer.text.length).to.be.at.most(2048);
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
  });

  it('uses zero defaults without creating member, attendance or activity records', () => {
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    expect(store.levelTips(guildId, userId, timestamp).kinds).to.deep.equal([
      'voice',
      'chat',
    ]);
    expect(store.member(guildId, userId)).to.equal(undefined);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
  });

  it('uses only the selected member and guild instead of the caller or server totals', () => {
    rounds(10);
    activity(0, 0);
    activity(51, 3600001, otherId);
    rounds(100, timestamp, otherId, otherGuild);
    activity(100, 7200000, otherId, day, otherGuild);
    const selected = xpReply(
      store,
      request({ id: otherId, username: '대상' }),
      timestamp,
    );
    expect(selected.embeds[0].footer.text).to.equal(text(['steady']));
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      text(['casino', 'voice', 'chat']),
    );
    expect(selected.allowedMentions.parse).to.deep.equal([]);
  });

  it('resets tips at Korean midnight, not UTC midnight or a rolling 24-hour boundary', () => {
    const midnight = Date.parse('2026-12-10T00:00:00+09:00');
    rounds(10, midnight - 1);
    activity(51, 3600001);
    expect(store.levelTips(guildId, userId, midnight - 1).kinds).to.deep.equal([
      'casino',
    ]);
    expect(store.levelTips(guildId, userId, midnight).kinds).to.deep.equal([
      'voice',
      'chat',
    ]);
    expect(
      store.levelTips(guildId, userId, Date.parse('2026-12-10T08:59:59+09:00'))
        .kinds,
    ).to.deep.equal(['voice', 'chat']);
  });

  it('includes the first millisecond of today and excludes the next midnight', () => {
    const { start, end } = statsPeriod(1, timestamp);
    rounds(10, start - 1);
    rounds(9, start);
    rounds(100, end);
    activity(51, 3600001);
    expect(store.levelTips(guildId, userId, timestamp).kinds).to.deep.equal([
      'steady',
    ]);
    rounds(1, end - 1);
    expect(store.levelTips(guildId, userId, timestamp).kinds).to.deep.equal([
      'casino',
    ]);
  });

  for (const game of XP_GAMES)
    it(`includes settled ${game} participations in the ten-play threshold`, () => {
      rounds(10);
      store.database.prepare('UPDATE xp_game_rounds SET game = ?').run(game);
      activity(51, 3600001);
      expect(store.levelTips(guildId, userId, timestamp).kinds).to.deep.equal([
        'casino',
      ]);
    });

  it('counts unique chat activity even during reward cooldown rather than XP awards', () => {
    for (let index = 0; index < 51; index += 1)
      store.message(guildId, userId, `message-${index}`, timestamp + index);
    store.message(guildId, userId, 'message-0', timestamp + 100);
    expect(store.stats(guildId, userId, 1, timestamp)).to.include({
      messages: 51,
      earnedXp: 4,
    });
    expect(store.levelTips(guildId, userId, timestamp).kinds).to.deep.equal([
      'voice',
    ]);
  });

  for (const reduction of [0, 25, 50, 100])
    it(`uses the current ${reduction}% mute reduction without changing rewards`, () => {
      store.updateSettings(
        guildId,
        'activity',
        { voiceMuteReductionPercent: reduction },
        0,
        { userId: XP_OWNER_ID, roleIds: [] },
        timestamp,
      );
      activity(51, 0);
      const before = store.database
        .prepare('SELECT total_changes() AS n')
        .get().n;
      const tips = store.levelTips(guildId, userId, timestamp);
      expect(tips.voiceMuteReductionPercent).to.equal(reduction);
      const footer = xpReply(store, request(), timestamp).embeds[0].footer.text;
      expect(footer).to.equal(text(['voice'], reduction));
      expect(footer).to.include('혼자 있어도, 잠수방에 있어도');
      expect(footer).not.to.include('보상 대상');
      expect(footer).to.include(
        `본인 음소거·헤드셋 음소거 중에는 획득량이 ${reduction}%`,
      );
      expect(
        store.database.prepare('SELECT total_changes() AS n').get().n,
      ).to.equal(before);
    });

  it('keeps tips fresh when settings and activity change without cached or background updates', () => {
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      text(['voice', 'chat']),
    );
    store.updateSettings(
      guildId,
      'activity',
      { voiceMuteReductionPercent: 75 },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      timestamp,
    );
    expect(
      xpReply(store, request(), timestamp).embeds[0].footer.text,
    ).to.include('75%');
    activity(51, 3600001);
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      text(['steady']),
    );
    rounds(10);
    expect(xpReply(store, request(), timestamp).embeds[0].footer.text).to.equal(
      text(['casino']),
    );
  });

  it('uses an attendance reminder that remains appropriate after checking in', () => {
    activity(51, 3600001);
    store.checkIn(guildId, userId, timestamp);
    const footer = xpReply(store, request(), timestamp).embeds[0].footer.text;
    expect(footer).to.equal(
      '🌱 채팅도 음챗도 꾸준히, 아주 좋은 페이스예요! 매일 출석도 잊지 마세요. 다음 레벨이 기다리고 있어요!',
    );
    expect(footer).not.to.include('오늘 출석까지 챙기면');
  });

  it('keeps all three tips within footer and embed limits and replaces the gauge tutorial', () => {
    rounds(10);
    const embed = xpReply(store, request(), timestamp).embeds[0];
    expect(embed.footer.text).to.equal(text(['casino', 'voice', 'chat']));
    expect(embed.footer.text).not.to.include('게이지는');
    expect(embed.footer.text).to.include('채팅으로 경험치를');
    expect(embed.footer.text).not.to.include('대화');
    expect(embed.footer.text.length).to.be.at.most(2048);
    expect(
      embed.title.length + embed.description.length + embed.footer.text.length,
    ).to.be.at.most(6000);
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
  });

  it('uses the existing covering index and reads at most ten game entries', () => {
    rounds(100);
    const prepare = sinon.spy(store.database, 'prepare');
    let sql;
    try {
      store.levelTips(guildId, userId, timestamp);
      sql = prepare
        .getCalls()
        .map((call) => call.args[0])
        .find((query) => query.includes('FROM xp_game_rounds'));
    } finally {
      prepare.restore();
    }
    expect(sql).to.include('LIMIT ?');
    const { start, end } = statsPeriod(1, timestamp);
    const values = [guildId, userId, ...XP_GAMES, start, end, 10];
    expect(store.database.prepare(sql).get(...values).roundCount).to.equal(10);
    const details = store.database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...values)
      .map((row) => row.detail)
      .join('\n');
    expect(details).to.include('COVERING INDEX xp_games_cooldown');
    expect(details).to.include(
      'guild_id=? AND user_id=? AND game=? AND created_at>? AND created_at<?',
    );
    expect(details).not.to.include('SCAN xp_game_rounds');
  });

  it('checkpoints current AFK voice duration before selecting the native command tips', async () => {
    const clock = sinon.useFakeTimers({ now: timestamp, toFake: ['Date'] });
    try {
      activity(51, 0);
      const guild = {
        id: guildId,
        afkChannelId: 'afk',
        voiceStates: { cache: new Map() },
      };
      guild.voiceStates.cache.set(userId, {
        id: userId,
        channelId: 'afk',
        member: { user: { bot: false } },
      });
      const tracker = new XpTracker(store, guildId);
      tracker.start(guild, [userId], timestamp - 3600001);
      const responses = [];
      await handleXpInteraction(
        {
          ...request(),
          async deferReply(options) {
            expect(options).to.equal(undefined);
            this.deferred = true;
          },
          async editReply(response) {
            responses.push(response);
          },
        },
        store,
        tracker,
      );
      expect(responses).to.have.length(1);
      expect(responses[0].embeds[0].footer.text).to.equal(text(['steady']));
      expect(store.stats(guildId, userId, 1, timestamp).voiceMs).to.equal(
        3600001,
      );
      expect(store.profile(guildId, userId).xp).to.equal(240);
    } finally {
      clock.restore();
    }
  });
});
