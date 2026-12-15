import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { EmbedBuilder } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_GAMES } from '../src/xp-games.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { statsPeriod } from '../src/xp.js';
import {
  economyCommands,
  economyReply,
  isEconomyCommand,
} from '../src/xp-economy-ui.js';
import { handleXpInteraction, xpCommands, xpReply } from '../src/xp-bot.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const otherId = '333333333333333333';
const departedId = '444444444444444444';
const adminRole = '555555555555555555';
const zero = {
  roundCount: 0,
  wageredXp: 0,
  payoutXp: 0,
  netXp: 0,
  profitRate: 0,
};

describe('Lifetime game records', () => {
  let store, economy, members;
  beforeEach(() => {
    store = new XpStore(':memory:');
    members = new Map(
      [userId, otherId, departedId, XP_OWNER_ID].map((id) => [
        id,
        { userId: id, bot: false, joinedAt: 1, roleIds: [] },
      ]),
    );
    for (const id of members.keys()) store.activate(guildId, id, 1000, 1);
    economy = new XpEconomy(store, {
      guildId,
      rng: () => 0,
      visualRng: () => 0,
      discord: { member: async (id) => members.get(id) ?? null },
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });

  function round(
    game,
    amountXp,
    payoutMilli,
    user = userId,
    guild = guildId,
    generation = 1,
    timestamp = 0,
  ) {
    store.database
      .prepare(
        `
      INSERT INTO xp_game_rounds (guild_id,user_id,game,amount_xp,payout_milli,outcome,
        settings_version,snapshot_json,generation,created_at)
      VALUES (?,?,?,?,?,'legacy',0,'{"mode":"basic"}',?,?)
    `,
      )
      .run(guild, user, game, amountXp, payoutMilli, generation, timestamp);
  }
  function history() {
    round('slots', 1000, 500000);
    round('slots', 1000, 1600000);
    round('wheel', 100, 0);
    round('oddEven', 100, 188000);
    round('dice', 1, 2820);
    round('slots', 100, 5000000, otherId);
    round('wheel', 1000, 0, departedId);
    round('dice', 1000, 100000000, userId, '999999999999999999');
  }

  it('returns every game and zero totals before the first wager without NaN or infinite rates', async () => {
    const records = await economy.execute('game.records', userId);
    expect(records.total).to.deep.equal(zero);
    expect(records.games).to.deep.equal(
      XP_GAMES.map((game) => ({ game, ...zero })),
    );
    expect(XP_KO.gameRecordValue(records.total)).to.equal(
      '**총 플레이 횟수:** 0회 · **사용한 총 자금:** 0 xp\n**순이익:** 0 xp · **이익률:** 0%',
    );
  });

  for (const [days, firstDay] of [
    [1, '2026-12-09'],
    [7, '2026-12-03'],
    [30, '2026-11-10'],
  ])
    it(`filters ${days}-day server game statistics at exact Korean midnight boundaries`, () => {
      const timestamp = Date.parse('2026-12-09T23:59:59.999+09:00');
      const start = Date.parse(`${firstDay}T00:00:00+09:00`);
      const end = Date.parse('2026-12-10T00:00:00+09:00');
      expect(statsPeriod(days, timestamp)).to.deep.equal({
        firstDay,
        lastDay: '2026-12-09',
        start,
        end,
      });
      round('slots', 100, 500000, userId, guildId, 1, start - 1);
      round('slots', 100, 200000, userId, guildId, 1, start);
      round('wheel', 100, 0, userId, guildId, 1, end - 1);
      round('dice', 100, 100000000, userId, guildId, 1, end);
      const records = store.gameRecords(guildId, null, { days, timestamp });
      expect(records.total).to.deep.equal({
        roundCount: 2,
        wageredXp: 200,
        payoutXp: 200,
        netXp: 0,
        profitRate: 0,
      });
      expect(
        records.games.find((record) => record.game === 'slots'),
      ).to.include({
        roundCount: 1,
        netXp: 100,
        profitRate: 100,
      });
      expect(
        records.games.find((record) => record.game === 'dice'),
      ).to.deep.equal({
        game: 'dice',
        ...zero,
      });
      expect(store.gameRecords(guildId).total.roundCount).to.equal(4);
      const reply = xpReply(
        store,
        {
          guildId,
          commandName: XP_KO.statsCommand,
          user: { id: userId },
          options: { getInteger: () => days, getUser: () => null },
        },
        timestamp,
      );
      expect(reply.embeds[0].fields[0].value).to.equal(
        `${XP_KO.gameRecordValue(records.total)}\n\n${XP_KO.gameRecordsDivider}`,
      );
      expect(reply.embeds[0].title).to.equal(
        XP_KO.statsTitle(XP_KO.serverName, days),
      );
    });

  it('keeps Korean day ranges correct across midnight, year changes and leap days', () => {
    for (const [now, firstDay, lastDay, nextDay] of [
      ['2026-12-09T14:59:59.999Z', '2026-12-09', '2026-12-09', '2026-12-10'],
      ['2026-12-09T15:00:00Z', '2026-12-10', '2026-12-10', '2026-12-11'],
      ['2026-12-31T15:00:00Z', '2027-01-01', '2027-01-01', '2027-01-02'],
      ['2028-02-29T15:00:00Z', '2028-03-01', '2028-03-01', '2028-03-02'],
    ]) {
      expect(statsPeriod(1, Date.parse(now))).to.deep.equal({
        firstDay,
        lastDay,
        start: Date.parse(`${firstDay}T00:00:00+09:00`),
        end: Date.parse(`${nextDay}T00:00:00+09:00`),
      });
    }
    expect(
      statsPeriod(7, Date.parse('2028-03-01T00:00:00+09:00')).firstDay,
    ).to.equal('2028-02-24');
  });

  it('rejects invalid game-statistics periods instead of returning lifetime totals', () => {
    for (const days of [0, -1, 31, 1.5, '7', NaN, undefined]) {
      expect(() =>
        store.gameRecords(guildId, null, { days, timestamp: 0 }),
      ).to.throw(RangeError, 'Days must be between 1 and 30.');
    }
    expect(() =>
      store.gameRecords(guildId, null, { days: 7, timestamp: NaN }),
    ).to.throw(RangeError);
  });

  it('adds period-filtered server totals and all four games to the compact native statistics without writes', () => {
    const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
    history();
    store.database
      .prepare('UPDATE xp_game_rounds SET created_at = ?')
      .run(timestamp);
    round(
      'slots',
      100000,
      900000000,
      userId,
      guildId,
      1,
      Date.parse('2026-12-02T23:59:59.999+09:00'),
    );
    store.leave(guildId, departedId, timestamp);
    store.message(guildId, userId, 'stats-message', timestamp);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const reply = xpReply(
      store,
      {
        guildId,
        commandName: XP_KO.statsCommand,
        user: { id: userId },
        options: { getInteger: () => null, getUser: () => null },
      },
      timestamp,
    );
    const embed = reply.embeds[0];
    expect(embed.title).to.equal('서버 활동 통계: 최근 7일');
    expect(embed.description.split('\n')).to.have.length(2);
    expect(embed.description).to.include('**메시지 수:** 1');
    expect(embed.fields.map((field) => field.name)).to.deep.equal([
      '전체 게임 전적',
      'PVE',
      'PVP',
    ]);
    expect(embed.fields[0].value).to.equal(
      '**총 플레이 횟수:** 7회 · **사용한 총 자금:** 3,301 xp\n**순이익:** +3,990 xp · **이익률:** +120.87%\n\n' +
        XP_KO.gameRecordsDivider,
    );
    const expected = [
      {
        game: 'slots',
        roundCount: 3,
        wageredXp: 2100,
        netXp: 5000,
        profitRate: (5000 / 2100) * 100,
      },
      {
        game: 'wheel',
        roundCount: 2,
        wageredXp: 1100,
        netXp: -1100,
        profitRate: -100,
      },
      {
        game: 'oddEven',
        roundCount: 1,
        wageredXp: 100,
        netXp: 88,
        profitRate: 88,
      },
      {
        game: 'dice',
        roundCount: 1,
        wageredXp: 1,
        netXp: 2,
        profitRate: 200,
      },
    ];
    for (const record of expected) {
      const group = ['slots', 'wheel'].includes(record.game) ? 1 : 2;
      expect(embed.fields[group].value).to.include(
        `**${XP_KO.games[record.game].command}**\n${XP_KO.gameRecordValue(record)}`,
      );
    }
    expect(embed.footer.text).to.equal(XP_KO.statsGameRecordsHelp);
    expect(embed.footer.text).to.include('조회 기간·회원 합산');
    expect(reply.allowedMentions.parse).to.deep.equal([]);
    expect(store.gameRecords(guildId).total.roundCount).to.equal(8);
    expect(
      store.gameRecords(guildId, userId, { days: 7, timestamp }).total,
    ).to.include({ roundCount: 5, wageredXp: 2201, netXp: 90 });
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
  });

  it('shows zero server game statistics in an empty period even when older history exists', () => {
    history();
    const reply = xpReply(
      store,
      {
        guildId,
        commandName: XP_KO.statsCommand,
        user: { id: userId },
        options: { getInteger: () => null, getUser: () => null },
      },
      Date.parse('2026-12-09T12:00:00+09:00'),
    );
    expect(reply.embeds[0].fields).to.have.length(3);
    for (const field of reply.embeds[0].fields) {
      expect(field.value).to.include(XP_KO.gameRecordValue(zero));
      expect(field.value).not.to.match(/NaN|Infinity/);
    }
  });

  it('retains both PVP participants and fee losses without counting non-game income', () => {
    const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
    round('dice', 100, 190000, userId, guildId, 1, timestamp);
    round('dice', 100, 0, otherId, guildId, 1, timestamp);
    store.attendance(guildId, userId, timestamp);
    store.message(guildId, userId, 'income-not-game', timestamp);
    const records = store.gameRecords(guildId, null, { days: 7, timestamp });
    expect(records.total).to.deep.equal({
      roundCount: 2,
      wageredXp: 200,
      payoutXp: 190,
      netXp: -10,
      profitRate: -5,
    });
    expect(
      store.gameRecords(guildId, userId, { days: 7, timestamp }).total,
    ).to.include({ roundCount: 1, netXp: 90, profitRate: 90 });
    expect(
      store.gameRecords(guildId, otherId, { days: 7, timestamp }).total,
    ).to.include({ roundCount: 1, netXp: -100, profitRate: -100 });
  });

  it('excludes a reserved solo game until its result is revealed and recorded', async () => {
    const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
    economy.clock = () => timestamp;
    store.database
      .prepare(
        'UPDATE xp_members SET xp_milli=10000000 WHERE guild_id=? AND user_id=?',
      )
      .run(guildId, userId);
    const period = { days: 7, timestamp };
    const input = { game: 'slots', amount: 1000, key: 'stats-deferred' };
    await economy.execute(
      'game.play',
      userId,
      input,
      async (preview, signal, reveal) => {
        expect(preview.amountXp).to.equal(1000);
        expect(store.gameRecords(guildId, null, period).total).to.deep.equal(
          zero,
        );
        reveal();
      },
    );
    await economy.execute('game.play', userId, input);
    expect(store.gameRecords(guildId, null, period).total).to.deep.equal({
      roundCount: 1,
      wageredXp: 1000,
      payoutXp: 1600,
      netXp: 600,
      profitRate: 60,
    });
  });

  it('leaves explicit self and target-member activity statistics unchanged and skips game aggregation', () => {
    const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
    const readRecords = store.gameRecords;
    store.gameRecords = () => {
      throw new Error('Personal statistics must not aggregate game records.');
    };
    try {
      for (const id of [userId, otherId]) {
        const reply = xpReply(
          store,
          {
            guildId,
            commandName: XP_KO.statsCommand,
            user: { id: userId },
            options: {
              getInteger: () => 7,
              getUser: () => ({ id, username: '회원' }),
            },
          },
          timestamp,
        );
        expect(reply.embeds[0].description.split('\n')).to.have.length(2);
        expect(reply.embeds[0].fields).to.equal(undefined);
        expect(reply.embeds[0].footer).to.equal(undefined);
        expect(reply.allowedMentions.parse).to.deep.equal([]);
      }
    } finally {
      store.gameRecords = readRecords;
    }
  });

  it('keeps large balances and fractional fees within Discord field and embed limits', () => {
    const timestamp = Date.parse('2026-12-09T12:00:00+09:00');
    for (const game of XP_GAMES)
      round(game, 1000000000, 999999999999, userId, guildId, 1, timestamp);
    const embed = xpReply(
      store,
      {
        guildId,
        commandName: XP_KO.statsCommand,
        user: { id: userId },
        options: { getInteger: () => 30, getUser: () => null },
      },
      timestamp,
    ).embeds[0];
    expect(embed.fields[0].value).to.include('**순이익:** 0 xp');
    expect(embed.description.length).to.be.at.most(4096);
    for (const field of embed.fields)
      expect(field.value.length).to.be.at.most(1024);
    const length =
      embed.title.length +
      embed.description.length +
      embed.footer.text.length +
      embed.fields.reduce(
        (sum, field) => sum + field.name.length + field.value.length,
        0,
      );
    expect(length).to.be.at.most(6000);
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
  });

  it('dispatches public server game statistics through /통계 without administrator permissions', async () => {
    const timestamp = Date.now();
    round('slots', 100, 200000, userId, guildId, 1, timestamp);
    const responses = [];
    await handleXpInteraction(
      {
        commandName: XP_KO.statsCommand,
        guildId,
        user: { id: userId },
        options: { getInteger: () => null, getUser: () => null },
        isChatInputCommand: () => true,
        isButton: () => false,
        async deferReply(options) {
          this.deferred = true;
          expect(options).to.equal(undefined);
        },
        async editReply(response) {
          responses.push(response);
        },
      },
      store,
      { guildId, active: true, checkpoint() {} },
      () => false,
      economy,
    );
    expect(responses).to.have.length(1);
    expect(responses[0].embeds[0].fields[0].value).to.include(
      '**이익률:** +100%',
    );
    expect(responses[0].allowedMentions.parse).to.deep.equal([]);
    await expectRejected(economy.execute('admin.summary', userId), 'FORBIDDEN');
  });

  it('reports rounded active-member XP mean and median for empty, odd, even and legacy fractional distributions', async () => {
    const ids = [...members.keys()];
    for (const [balances, average, median] of [
      [[], 0, 0],
      [[0], 0, 0],
      [[1001], 1, 1],
      [[10000, 0, 1000], 4, 1],
      [[100000, 2000, 1000, 3000], 27, 3],
      [[0, 0, 0, 1000], 0, 0],
      [[1, 2], 0, 0],
    ]) {
      store.database
        .prepare('UPDATE xp_members SET active = 0 WHERE guild_id = ?')
        .run(guildId);
      balances.forEach((balance, index) =>
        store.database
          .prepare(
            'UPDATE xp_members SET active = 1, xp_milli = ? WHERE guild_id = ? AND user_id = ?',
          )
          .run(balance, guildId, ids[index]),
      );
      store.activate('999999999999999999', userId, 1000, 1);
      store.database
        .prepare('UPDATE xp_members SET xp_milli = 999999 WHERE guild_id = ?')
        .run('999999999999999999');
      const before = store.database
        .prepare('SELECT total_changes() AS n')
        .get().n;
      const summary = economy.summary(members.get(XP_OWNER_ID));
      expect(summary.members).to.equal(balances.length);
      expect(summary.balanceMilli).to.equal(
        balances.reduce((sum, balance) => sum + balance, 0),
      );
      expect(summary.averageBalanceXp).to.be.closeTo(average, 1e-12);
      expect(summary.medianBalanceXp).to.be.closeTo(median, 1e-12);
      expect(summary.shopSpentXp).to.equal(0);
      expect(
        store.database.prepare('SELECT total_changes() AS n').get().n,
      ).to.equal(before);
    }
  });

  it('reports lifetime guild shop charges net of actual refunds across order states and membership generations without writes', () => {
    const insert = store.database.prepare(`
      INSERT INTO xp_orders (guild_id,user_id,product_id,product_version,
        snapshot_json,role_id,amount_milli,generation,reset_version,state,
        refund_milli,available_at,created_at,updated_at)
      VALUES (?,?,1,0,'{}',?,?,1,0,?,?,0,0,0)
    `);
    [
      ['completed', 100125, 0],
      ['pending', 200000, 0],
      ['processing', 300000, 0],
      ['review', 400000, 0],
      ['refunded', 500000, 500000],
      ['refunded', 750000, 250000],
      ['refund_forfeited', 600000, 0],
    ].forEach(([state, amount, refund], index) =>
      insert.run(guildId, userId, `role-${index}`, amount, state, refund),
    );
    insert.run(guildId, departedId, 'departed', 800000, 'completed', 0);
    insert.run('999999999999999999', userId, 'other', 900000, 'completed', 0);
    store.database
      .prepare(
        'UPDATE xp_members SET active = 0, generation = 2, reset_version = 1 WHERE guild_id = ? AND user_id IN (?, ?)',
      )
      .run(guildId, userId, departedId);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const summary = economy.summary(members.get(XP_OWNER_ID));
    expect(summary.shopSpentXp).to.equal(2900.125);
    expect(summary.orders).to.deep.equal({
      completed: 2,
      pending: 1,
      processing: 1,
      review: 1,
      refunded: 2,
      refund_forfeited: 1,
    });
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
  });

  it('rounds aggregate payouts once without rewriting fractional historical games', async () => {
    history();
    const records = await economy.execute('game.records', userId);
    expect(records.total).to.include({
      roundCount: 5,
      wageredXp: 2201,
      payoutXp: 2291,
      netXp: 90,
    });
    expect(records.total.profitRate).to.be.closeTo((90 / 2201) * 100, 1e-12);
    expect(
      store.database
        .prepare(
          'SELECT SUM(payout_milli) AS total FROM xp_game_rounds WHERE guild_id=? AND user_id=?',
        )
        .get(guildId, userId).total,
    ).to.equal(2290820);
    expect(records.games[0]).to.deep.equal({
      game: 'slots',
      roundCount: 2,
      wageredXp: 2000,
      payoutXp: 2100,
      netXp: 100,
      profitRate: 5,
    });
    expect(records.games[1]).to.deep.equal({
      game: 'wheel',
      roundCount: 1,
      wageredXp: 100,
      payoutXp: 0,
      netXp: -100,
      profitRate: -100,
    });
    expect(records.games[2]).to.include({
      game: 'oddEven',
      netXp: 88,
      profitRate: 88,
    });
    expect(records.games[3]).to.include({
      game: 'dice',
      wageredXp: 1,
      payoutXp: 3,
      netXp: 2,
      profitRate: 200,
    });
    expect(records.games.reduce((sum, row) => sum + row.wageredXp, 0)).to.equal(
      records.total.wageredXp,
    );
    expect(
      records.games.reduce((sum, row) => sum + row.netXp, 0),
    ).to.be.closeTo(records.total.netXp, 1e-12);
  });

  it('reads more than one history page and remains independent of current enabled modes and rewards', async () => {
    for (let index = 0; index < 120; index += 1) round('dice', 1, 2820);
    const before = store.gameRecords(guildId, userId);
    expect(before.total).to.include({
      roundCount: 120,
      wageredXp: 120,
      payoutXp: 338,
      netXp: 218,
      profitRate: (218 / 120) * 100,
    });
    const games = store.settings(guildId, 'games');
    games.value.dice.enabled = false;
    store.updateSettings(
      guildId,
      'games',
      games.value,
      games.version,
      { userId: XP_OWNER_ID, roleIds: [] },
      1000,
    );
    expect(await economy.execute('game.records', userId)).to.deep.equal(before);
    expect(
      store.database
        .prepare('SELECT snapshot_json FROM xp_game_rounds LIMIT 1')
        .get().snapshot_json,
    ).to.equal('{"mode":"basic"}');
  });

  it('keeps lifetime history across resets and rejoins, while server records include departed members and exclude other guilds', async () => {
    history();
    const before = store.gameRecords(guildId, userId);
    store.transaction(() => store.resetBalance(guildId, userId, 2000, 'test'));
    store.leave(guildId, userId, 3000);
    store.activate(guildId, userId, 4000, 2);
    members.get(userId).joinedAt = 2;
    store.leave(guildId, departedId, 3000);
    members.delete(departedId);
    expect(await economy.execute('game.records', userId)).to.deep.equal(before);
    const summary = await economy.execute('admin.summary', XP_OWNER_ID);
    expect(summary.gameRecords.total).to.include({
      roundCount: 7,
      wageredXp: 3301,
      payoutXp: 7291,
      netXp: 3990,
    });
    expect(summary.gameRecords.total.profitRate).to.be.closeTo(
      (3990 / 3301) * 100,
      1e-12,
    );
    expect(summary.gameRecords.games[1]).to.include({
      wageredXp: 1100,
      netXp: -1100,
      profitRate: -100,
    });
  });

  it('allows selecting current members while restricting dashboard server totals to delegated admin.view, without any database mutations', async () => {
    history();
    await expectRejected(economy.execute('admin.summary', userId), 'FORBIDDEN');
    store.updateSettings(
      guildId,
      'access',
      { adminRoles: { [adminRole]: ['admin.view'] } },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      1000,
    );
    members.get(userId).roleIds.push(adminRole);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    expect(
      (await economy.execute('admin.summary', userId)).gameRecords,
    ).to.deep.equal(store.gameRecords(guildId));
    const selected = await economy.execute('game.records', userId, {
      userId: otherId,
    });
    expect(selected).to.deep.equal(store.gameRecords(guildId, otherId));
    expect(selected.total).to.include({
      roundCount: 1,
      wageredXp: 100,
      payoutXp: 5000,
      netXp: 4900,
      profitRate: 4900,
    });
    expect(await economy.execute('game.records', userId)).to.deep.equal(
      store.gameRecords(guildId, userId),
    );
    await economy.execute('game.records', otherId);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
    members.delete(otherId);
    await expectRejected(
      economy.execute('game.records', otherId),
      'INVALID_MEMBER',
    );
  });

  it('supports validated selected-member game periods using the trusted clock without writes', async () => {
    const timestamp = Date.parse('2026-12-13T12:00:00+09:00');
    economy.clock = () => timestamp;
    round('slots', 100, 200000, otherId, guildId, 1, timestamp);
    round('wheel', 100, 0, otherId, guildId, 1, timestamp - 8 * 86400000);
    round('slots', 100, 900000, userId, guildId, 1, timestamp);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    for (const days of [1, 7, 30]) {
      const records = await economy.execute('game.records', userId, {
        userId: otherId,
        days,
      });
      expect(records).to.deep.equal(
        store.gameRecords(guildId, otherId, { days, timestamp }),
      );
      expect(records.total.roundCount).to.equal(days === 30 ? 2 : 1);
    }
    for (const days of [undefined, null, 0, -1, 31, 1.5, '7', NaN])
      await expectRejected(
        economy.execute('game.records', userId, { userId: otherId, days }),
        'INVALID_PROFILE_PERIOD',
      );
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
  });

  it('rejects invalid overrides, invalid targets, bots and departed or stale members instead of falling back to self or server totals', async () => {
    history();
    for (const input of [
      { guildId: '999999999999999999' },
      { userId: otherId, guildId: '999999999999999999' },
      { targetUserId: otherId },
      { userId: otherId, after: 1 },
    ])
      await expectRejected(
        economy.execute('game.records', userId, input),
        'INVALID_TRANSACTION',
      );
    for (const target of [undefined, null, '', 'invalid', 123, {}, otherId]) {
      if (target === otherId) members.get(otherId).bot = true;
      await expectRejected(
        economy.execute('game.records', userId, { userId: target }),
        'INVALID_MEMBER',
      );
    }
    members.get(otherId).bot = false;
    members.get(otherId).joinedAt = 2;
    await expectRejected(
      economy.execute('game.records', userId, { userId: otherId }),
      'STALE_MEMBER',
    );
    members.get(otherId).joinedAt = 1;
    store.leave(guildId, otherId, 3000);
    await expectRejected(
      economy.execute('game.records', userId, { userId: otherId }),
      'STALE_MEMBER',
    );
    members.delete(otherId);
    store.activate('999999999999999999', otherId, 4000, 1);
    await expectRejected(
      economy.execute('game.records', userId, { userId: otherId }),
      'INVALID_MEMBER',
    );
    members.delete(userId);
    await expectRejected(
      economy.execute('game.records', userId, { userId: XP_OWNER_ID }),
      'INVALID_MEMBER',
    );
  });

  it('counts one settled wager on idempotent replay and does not count rejected wagers or grant non-game XP to records', async () => {
    store.database
      .prepare(
        'UPDATE xp_members SET xp_milli=10000000 WHERE guild_id=? AND user_id=?',
      )
      .run(guildId, userId);
    const input = { game: 'slots', amount: 1000, key: 'records-round' };
    await economy.execute('game.play', userId, input);
    await economy.execute('game.play', userId, input);
    await expectRejected(
      economy.execute('game.play', userId, {
        ...input,
        amount: 999999999,
        key: 'invalid-wager',
      }),
      'INVALID_BET',
    );
    store.attendance(guildId, userId, Date.now());
    expect((await economy.execute('game.records', userId)).total).to.deep.equal(
      {
        roundCount: 1,
        wageredXp: 1000,
        payoutXp: 1600,
        netXp: 600,
        profitRate: 60,
      },
    );
  });

  it('replaces /게임전적 registration while preserving its public reply for profile buttons and in-flight commands', async () => {
    history();
    const command = economyCommands().find((item) => item.name === '게임전적');
    expect(command).to.equal(undefined);
    expect(isEconomyCommand('게임전적')).to.equal(true);
    expect(isEconomyCommand('도박전적')).to.equal(false);
    expect(xpCommands().some((item) => item.name === '도박전적')).to.equal(
      false,
    );
    expect(xpCommands().some((item) => item.name === '게임전적')).to.equal(
      false,
    );
    const responses = [];
    const interaction = {
      commandName: '게임전적',
      guildId,
      user: { id: userId },
      options: { getUser: () => null },
      isChatInputCommand: () => true,
      isButton: () => false,
      async deferReply(options) {
        expect(options).to.equal(undefined);
      },
      async editReply(reply) {
        responses.push(reply);
      },
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(responses).to.have.length(1);
    const reply = responses[0];
    expect(reply.embeds[0].title).to.equal('게임전적');
    expect(reply.embeds[0].description).to.equal(`<@${userId}>`);
    expect(reply.allowedMentions.parse).to.deep.equal([]);
    expect(reply.embeds[0].fields.map(({ name }) => name)).to.deep.equal([
      '전체 게임 전적',
      'PVE',
      'PVP',
    ]);
    const [, pve, pvp] = reply.embeds[0].fields;
    expect(
      reply.embeds[0].fields.every((field) => field.inline === false),
    ).to.equal(true);
    expect(reply.embeds[0].fields[0].value).to.match(/\n\n─{24}$/);
    expect(pve.value).to.match(/\n\n─{24}$/);
    expect(pvp.value).not.to.include(XP_KO.gameRecordsDivider);
    expect(pve.value).to.include('**슬롯**').and.to.include('**돌림판**');
    expect(pve.value).not.to.include('홀짝').and.not.to.include('주사위');
    expect(pvp.value).to.include('**홀짝**').and.to.include('**주사위**');
    expect(pvp.value).not.to.include('슬롯').and.not.to.include('돌림판');
    for (const [field, games] of [
      [pve, ['slots', 'wheel']],
      [pvp, ['oddEven', 'dice']],
    ]) {
      for (const game of games) {
        const record = store
          .gameRecords(guildId, userId)
          .games.find((item) => item.game === game);
        expect(field.value).to.include(XP_KO.gameRecordValue(record));
      }
    }
    expect(reply.embeds[0].fields[0].value).to.include(
      '사용한 총 자금:** 2,201 xp',
    );
    expect(reply.embeds[0].fields[0].value).to.include('순이익:** +90 xp');
    expect(reply.embeds[0].fields[0].value).to.include('이익률:** +4.09%');
    expect(reply.embeds[0].fields[0].value).to.include('총 플레이 횟수:** 5회');
    const empty = await economyReply(economy, {
      commandName: '게임전적',
      user: { id: XP_OWNER_ID },
      options: { getUser: () => null },
    });
    expect(
      empty.embeds[0].fields.every((field) =>
        field.value.includes('이익률:** 0%'),
      ),
    ).to.equal(true);
    expect(
      empty.embeds[0].fields.every((field) =>
        field.value.includes('총 플레이 횟수:** 0회'),
      ),
    ).to.equal(true);
  });

  it('dispatches selected members, explicit self and empty records through the public interaction handler without pinging anyone', async () => {
    history();
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    for (const targetId of [otherId, userId, XP_OWNER_ID]) {
      const responses = [];
      await handleXpInteraction(
        {
          commandName: '게임전적',
          guildId,
          user: { id: userId },
          options: {
            getUser(name) {
              expect(name).to.equal('대상');
              return { id: targetId, username: '@everyone **같은 이름**' };
            },
          },
          isChatInputCommand: () => true,
          isButton: () => false,
          async deferReply(options) {
            expect(options).to.equal(undefined);
          },
          async editReply(reply) {
            responses.push(reply);
          },
        },
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      expect(responses).to.have.length(1);
      const reply = responses[0];
      expect(reply.allowedMentions).to.deep.equal({
        parse: [],
        repliedUser: false,
      });
      expect(reply.embeds[0].description).to.equal(`<@${targetId}>`);
      const records = store.gameRecords(guildId, targetId);
      expect(reply.embeds[0].fields[0].value).to.equal(
        `${XP_KO.gameRecordValue(records.total)}\n\n${XP_KO.gameRecordsDivider}`,
      );
      for (const record of records.games)
        expect(
          reply.embeds[0].fields
            .slice(1)
            .some((field) =>
              field.value.includes(
                `**${XP_KO.games[record.game].command}**\n${XP_KO.gameRecordValue(record)}`,
              ),
            ),
        ).to.equal(true);
    }
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before + 3);
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action = 'diagnostic.interaction'",
        )
        .get().n,
    ).to.equal(3);
  });

  it('formats exact integer game counts with grouping and rejects missing, negative or fractional counts', () => {
    const record = {
      roundCount: 1234,
      wageredXp: 0,
      payoutXp: 0,
      netXp: 0,
      profitRate: 0,
    };
    expect(XP_KO.gameRecordValue(record)).to.include(
      '총 플레이 횟수:** 1,234회',
    );
    for (const roundCount of [undefined, null, -1, 1.5, Infinity, Number.NaN]) {
      expect(() => XP_KO.gameRecordValue({ ...record, roundCount })).to.throw(
        'Invalid game round count.',
      );
    }
  });
});

async function expectRejected(promise, code) {
  try {
    await promise;
    throw new Error(`Expected ${code}`);
  } catch (error) {
    expect(error.message).to.equal(code);
  }
}
