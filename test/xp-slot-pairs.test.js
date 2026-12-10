import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
  basicOutcomes,
  defaultGameSettings,
  drawGame,
  gameRtp,
  roundedGamePayout,
  unifiedSlotSettings,
  validateGameSettings,
} from '../src/xp-games.js';
import { gameReply } from '../src/xp-game-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XpStore } from '../src/xp-store.js';

describe('Unified slot pairs, jackpot and integer game payouts', () => {
  it('pays exactly one reward for all 27 layouts, including every pair position', () => {
    const config = defaultGameSettings('slots');
    const tickets = [0, 6000, 9536];
    for (const first of [0, 1, 2])
      for (const second of [0, 1, 2])
        for (const third of [0, 1, 2]) {
          const indexes = [first, second, third];
          const draws = indexes.map((index) => tickets[index]);
          const result = drawGame('slots', config, 1000, null, () =>
            draws.shift(),
          );
          const matched = indexes.find(
            (index) => indexes.filter((other) => other === index).length >= 2,
          );
          const count =
            matched === undefined
              ? 0
              : indexes.filter((index) => index === matched).length;
          const item = config.outcomes[matched];
          const multiplier =
            count === 3
              ? item.multiplierMilli
              : count === 2
                ? item.pairMultiplierMilli
                : 0;
          expect(result.matchCount).to.equal(count);
          expect(result.payoutMilli).to.equal(1000 * multiplier);
          expect(result.outcome).to.equal(count ? item.id : 'lose');
          expect(draws).to.have.length(0);
        }
  });

  it('has exact 94 percent RTP with rewards increasing as match probability decreases', () => {
    const config = validateGameSettings('slots', defaultGameSettings('slots'));
    expect(config.targetRtp).to.equal(94);
    expect(gameRtp('slots', config)).to.equal(94);
    const rows = config.outcomes
      .flatMap((item) => {
        const p = item.weight / 10000;
        return [
          {
            probability: 3 * p * p * (1 - p),
            multiplier: item.pairMultiplierMilli,
          },
          { probability: p ** 3, multiplier: item.multiplierMilli },
        ];
      })
      .sort((a, b) => b.probability - a.probability);
    rows.forEach((row, index) => {
      if (index)
        expect(row.multiplier).to.be.greaterThan(rows[index - 1].multiplier);
    });
    const jackpotProbability = config.outcomes[2].weight ** 3 / 10000 ** 3;
    expect(jackpotProbability).to.equal(0.000099897344);
    expect(Math.abs(jackpotProbability * 100 - 0.01)).to.be.lessThan(0.000011);
    expect(config.outcomes[2].multiplierMilli).to.equal(50000);
    expect(
      roundedGamePayout(1000, config.outcomes[2].multiplierMilli),
    ).to.equal(50000000);
  });

  it('rounds actual game payouts at integer milli boundaries and respects the rounded cap', () => {
    expect(roundedGamePayout(1, 2820)).to.equal(3000);
    expect(roundedGamePayout(1, 1499)).to.equal(1000);
    expect(roundedGamePayout(1, 1500)).to.equal(2000);
    const config = defaultGameSettings('wheel');
    config.mode = 'advanced';
    config.outcomes = [
      { id: 'reward', weight: 1, multiplierMilli: 1500 },
      { id: 'blank', weight: 1, multiplierMilli: 0 },
    ];
    config.maxPayoutXp = 1;
    expect(() => drawGame('wheel', config, 1, null, () => 0)).to.throw(
      'PAYOUT_LIMIT',
    );
    config.outcomes[0].multiplierMilli = 1499;
    expect(drawGame('wheel', config, 1, null, () => 0).payoutMilli).to.equal(
      1000,
    );
  });

  it('upgrades old slot rules without mutating saved rows or access restrictions', () => {
    const store = new XpStore(':memory:');
    try {
      const games = Object.fromEntries(
        ['slots', 'wheel', 'oddEven', 'dice'].map((kind) => [
          kind,
          defaultGameSettings(kind),
        ]),
      );
      games.slots = {
        ...games.slots,
        mode: 'basic',
        minBetXp: 1,
        maxBetXp: 4000,
        maxPayoutXp: 10000,
        allowedRoleIds: ['123456789012345678'],
        outcomes: basicOutcomes('slots'),
      };
      const json = JSON.stringify(games);
      store.database
        .prepare(
          'INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('guild', 'games', 3, json, 0, 'owner');
      const record = store.settings('guild', 'games');
      expect(record.version).to.equal(3);
      expect(record.value.slots.mode).to.equal('reels');
      expect(record.value.slots.minBetXp).to.equal(10);
      expect(record.value.slots.maxBetXp).to.equal(4000);
      expect(record.value.slots.maxPayoutXp).to.equal(200000);
      expect(record.value.slots.allowedRoleIds).to.deep.equal(
        games.slots.allowedRoleIds,
      );
      expect(record.value.slots.targetRtp).to.equal(94);
      expect(
        store.database
          .prepare('SELECT value_json FROM xp_settings WHERE guild_id = ?')
          .get('guild').value_json,
      ).to.equal(json);
      expect(unifiedSlotSettings(record.value.slots)).to.deep.equal(
        record.value.slots,
      );
    } finally {
      store.close();
    }
  });

  it('rejects legacy live modes, missing pair rewards and non-increasing triple rewards', () => {
    for (const mutate of [
      (config) => {
        config.mode = 'basic';
      },
      (config) => {
        delete config.outcomes[0].pairMultiplierMilli;
      },
      (config) => {
        config.outcomes[0].pairMultiplierMilli = 1600;
      },
    ]) {
      const config = defaultGameSettings('slots');
      mutate(config);
      expect(() => validateGameSettings('slots', config)).to.throw(
        'INVALID_SETTINGS',
      );
    }
  });

  it('shows bet and multiplier for paid pairs and jackpots and never prints fractional XP or float artifacts', () => {
    expect(XP_KO.xpValue(2.82)).to.equal('3 xp');
    expect(XP_KO.xpValue(1.8199999999999998)).to.equal('2 xp');
    expect(XP_KO.xpValue(-1.8199999999999998)).to.equal('-2 xp');
    expect(() => XP_KO.xpValue(Number.NaN)).to.throw(TypeError);
    const config = defaultGameSettings('slots');
    for (const [tickets, title] of [
      [[0, 6000, 0], '🎰 슬롯 | 1,000xp | ×0.5'],
      [[9536, 9536, 9536], '🎰 슬롯 | 1,000xp | ×50'],
    ]) {
      const result = drawGame('slots', config, 1000, null, () =>
        tickets.shift(),
      );
      const reply = gameReply({
        ...result,
        id: 1,
        game: 'slots',
        userId: '123456789012345678',
        amountXp: 1000,
        payoutXp: result.payoutMilli / 1000,
        netXp: result.payoutMilli / 1000 - 1000,
        profile: { xp: 1234 },
      });
      const embed = reply.embeds[0];
      expect(embed.title).to.equal(title);
      const netXp = result.payoutMilli / 1000 - 1000;
      expect(embed.description).to.include(
        `**${XP_KO.gameNetLabel}:** ${netXp > 0 ? '+' : ''}${XP_KO.xpValue(netXp)}`,
      );
      expect(embed.description).to.include('**보유 경험치:** 1,234 xp');
    }
  });
});
