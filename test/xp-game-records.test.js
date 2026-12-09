import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_GAMES } from '../src/xp-games.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import {
  economyCommands,
  economyReply,
  isEconomyCommand,
} from '../src/xp-economy-ui.js';
import { handleXpInteraction, xpCommands } from '../src/xp-bot.js';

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
  ) {
    store.database
      .prepare(
        `
      INSERT INTO xp_game_rounds (guild_id,user_id,game,amount_xp,payout_milli,outcome,
        settings_version,snapshot_json,generation,created_at)
      VALUES (?,?,?,?,?,'legacy',0,'{"mode":"basic"}',?,0)
    `,
      )
      .run(guild, user, game, amountXp, payoutMilli, generation);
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

  it('reports active-member XP mean and the actual middle balance(s) for empty, odd, even and fractional distributions', async () => {
    const ids = [...members.keys()];
    for (const [balances, average, median] of [
      [[], 0, 0],
      [[0], 0, 0],
      [[1001], 1.001, 1.001],
      [[10000, 0, 1000], 11 / 3, 1],
      [[100000, 2000, 1000, 3000], 26.5, 2.5],
      [[0, 0, 0, 1000], 0.25, 0],
      [[1, 2], 0.0015, 0.0015],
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
      expect(
        store.database.prepare('SELECT total_changes() AS n').get().n,
      ).to.equal(before);
    }
  });

  it('aggregates all historical games, counts gross payouts once and retains fractional historical payouts accurately', async () => {
    history();
    const records = await economy.execute('game.records', userId);
    expect(records.total).to.include({
      roundCount: 5,
      wageredXp: 2201,
      payoutXp: 2290.82,
      netXp: 89.82,
    });
    expect(records.total.profitRate).to.be.closeTo((89.82 / 2201) * 100, 1e-12);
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
      payoutXp: 2.82,
      netXp: 1.82,
      profitRate: 182,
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
      payoutXp: 338.4,
      netXp: 218.4,
      profitRate: 182,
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
      payoutXp: 7290.82,
      netXp: 3989.82,
    });
    expect(summary.gameRecords.total.profitRate).to.be.closeTo(
      (3989.82 / 3301) * 100,
      1e-12,
    );
    expect(summary.gameRecords.games[1]).to.include({
      wageredXp: 1100,
      netXp: -1100,
      profitRate: -100,
    });
  });

  it('allows selecting current members while restricting server totals to delegated admin.view, without any database mutations', async () => {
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

  it('registers and dispatches Korean /도박전적 as a public read with overall totals before PVE/PVP per-game groups', async () => {
    history();
    const command = economyCommands().find((item) => item.name === '도박전적');
    expect(command).to.include({
      name: '도박전적',
      description: XP_KO.gameRecordsDescription,
    });
    expect(command.options).to.have.length(1);
    expect(command.options[0]).to.include({
      name: '대상',
      description: XP_KO.gameRecordsMemberDescription,
      type: 6,
      required: false,
    });
    expect(isEconomyCommand('도박전적')).to.equal(true);
    expect(xpCommands().some((item) => item.name === '도박전적')).to.equal(
      true,
    );
    const responses = [];
    const interaction = {
      commandName: '도박전적',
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
      '사용한 총 자금:** 2201 xp',
    );
    expect(reply.embeds[0].fields[0].value).to.include('순이익:** +89.82 xp');
    expect(reply.embeds[0].fields[0].value).to.include('이익률:** +4.08%');
    expect(reply.embeds[0].fields[0].value).to.include('총 플레이 횟수:** 5회');
    const empty = await economyReply(economy, {
      commandName: '도박전적',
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
          commandName: '도박전적',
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
