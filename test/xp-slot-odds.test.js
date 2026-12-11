import { expect } from 'chai';
import { describe, it } from 'mocha';
import { escapeMarkdown } from 'discord.js';
import { PNG } from 'pngjs';
import {
  basicOutcomes,
  defaultGameSettings,
  slotOdds,
} from '../src/xp-games.js';
import {
  gameAnimationFrames,
  gameReply,
  slotOddsReply,
  wheelOddsReply,
} from '../src/xp-game-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { slotOddsImage } from '../src/xp-slot-image.js';

describe('Compact game results and current probability tables', () => {
  const reply = (config = defaultGameSettings('slots'), amountXp = 1000) =>
    slotOddsReply({ id: 42, settingsVersion: 7, amountXp, config });
  const table = (config, amountXp) => reply(config, amountXp).embeds[0];
  const field = (embed, label) =>
    embed.description.split(`**${label}:** `)[1]?.split(/\n| · \*\*/)[0];
  const defaultRows = [
    {
      symbol: 'cherry',
      cells: ['체리', '60%', '0.5배 (43.2%)', '1.6배 (21.6%)'],
    },
    {
      symbol: 'lemon',
      cells: ['레몬', '35.36%', '0.96배 (24.25%)', '2.1배 (4.42%)'],
    },
    {
      symbol: 'seven',
      cells: ['세븐', '4.64%', '7.76배 (0.62%)', '50배 (0.01%)'],
    },
  ];
  const expectImage = (config, expected) =>
    expect(
      reply(config).files[0].attachment.equals(
        slotOddsImage(XP_KO.slotTableHeaders, expected),
      ),
    ).to.equal(true);

  it('shows exact pair and triple probabilities beside rewards, with separate appearance/blank odds and integer theoretical RTP', () => {
    const config = defaultGameSettings('slots');
    const odds = slotOdds(config, 1000);
    expect(odds.blankProbability).to.equal(0.059065344);
    expect(odds.theoreticalRtp).to.equal(94);
    expect(odds.actualRtp).to.equal(94);
    const embed = table(config);
    expect(XP_KO.slotTableHeaders).to.deep.equal([
      '모양',
      '칸별 등장 확률',
      '2개 일치 보상',
      '3개 일치 보상',
    ]);
    expectImage(config, defaultRows);
    expect(embed.description).to.equal('**꽝 확률: 5.91%**\n기대수익률: 94%');
    const result = reply(config);
    expect(result.files).to.have.length(1);
    expect(result.files[0].name).to.equal('slots-odds-42-v7.png');
    expect(result.files[0]).not.to.have.property('description');
    expect(embed.image.url).to.equal('attachment://slots-odds-42-v7.png');
    expect(result.content).to.equal('');
    expect(result.attachments).to.deep.equal([]);
    expect(embed).not.to.have.property('fields');
    expect(embed).not.to.have.property('footer');
    expect(embed.description).not.to.match(/지급률|일치 확률|게임 #|설정/);
  });

  it('derives the RTP line from current slot rewards, rounds only display precision and keeps theoretical 94% at small bets', () => {
    const config = defaultGameSettings('slots');
    const before = structuredClone(config);
    expect(table(config, 10).description).to.include('기대수익률: 94%');
    expect(slotOdds(config, 10).actualRtp).to.be.greaterThan(94.9);
    config.outcomes.forEach((item) => {
      item.multiplierMilli = 0;
      item.pairMultiplierMilli = 0;
    });
    expect(table(config).description).to.equal(
      '**꽝 확률: 100%**\n기대수익률: 0%',
    );
    expect(table(before).description).to.include('기대수익률: 94%');
    for (const [value, expected] of [
      [94.49, '94%'],
      [94.5, '95%'],
    ]) {
      expect(XP_KO.gameExpectedRtp(value)).to.equal(`기대수익률: ${expected}`);
    }
    for (const invalid of [Number.NaN, Infinity, -1, null, '94']) {
      expect(() => XP_KO.gameExpectedRtp(invalid)).to.throw(
        'Invalid game return rate.',
      );
    }
  });

  it('rounds percentages and configurable reward multipliers to at most two decimal places without padding trailing zeros', () => {
    const config = defaultGameSettings('slots');
    config.outcomes[0].multiplierMilli = 1605;
    config.outcomes[1].pairMultiplierMilli = 965;
    const expected = structuredClone(defaultRows);
    expected[0].cells[3] = '1.61배 (21.6%)';
    expected[1].cells[2] = '0.97배 (24.25%)';
    expectImage(config, expected);
  });

  it('uses configured weights and treats zero or rounded-to-zero rewards as no payout rather than just counting different symbols', () => {
    const config = defaultGameSettings('slots');
    config.outcomes[0].pairMultiplierMilli = 0;
    expect(slotOdds(config, 1000).blankProbability).to.equal(0.491065344);
    config.outcomes[0].pairMultiplierMilli = 100;
    expect(slotOdds(config, 1).blankProbability).to.equal(0.491065344);
    config.outcomes.forEach((item, index) => {
      item.weight = [5000, 4000, 1000][index];
    });
    const odds = slotOdds(config, 1000);
    expect(
      odds.rows.find((item) => item.id === 'seven' && item.matches === 3)
        .probability,
    ).to.equal(0.001);
    const expected = structuredClone(defaultRows);
    expected.forEach((row, index) => {
      row.cells[1] = ['50%', '40%', '10%'][index];
    });
    expected[0].cells[2] = '0.1배 (37.5%)';
    expected[0].cells[3] = '1.6배 (12.5%)';
    expected[1].cells[2] = '0.96배 (28.8%)';
    expected[1].cells[3] = '2.1배 (6.4%)';
    expected[2].cells[2] = '7.76배 (2.7%)';
    expected[2].cells[3] = '50배 (0.1%)';
    expectImage(config, expected);
    expect(
      table({
        ...config,
        outcomes: config.outcomes.map((item) => ({
          ...item,
          pairMultiplierMilli: 0,
          multiplierMilli: 0,
        })),
      }).description,
    ).to.match(/^\*\*꽝 확률: 100%\*\*/);
  });

  it('renders aligned borders and visible headers/rows in a fixed-size PNG and rejects unsupported glyphs or overflowing values', () => {
    const image = PNG.sync.read(reply().files[0].attachment);
    expect([image.width, image.height]).to.deep.equal([880, 256]);
    const color = (x, y) => [
      ...image.data.subarray(
        (y * image.width + x) * 4,
        (y * image.width + x) * 4 + 4,
      ),
    ];
    for (const x of [0, 119, 319, 599, 879])
      expect(color(x, 150)).to.deep.equal([57, 58, 60, 255]);
    for (const y of [0, 63, 127, 191, 255])
      expect(color(200, y)).to.deep.equal([57, 58, 60, 255]);
    const max = defaultGameSettings('slots');
    max.outcomes.forEach((item) => {
      item.pairMultiplierMilli = 999999;
      item.multiplierMilli = 1000000;
    });
    expect(reply(max).files[0].attachment.length).to.be.lessThan(100000);
    expect(() =>
      slotOddsImage(XP_KO.slotTableHeaders, [
        { ...defaultRows[0], cells: ['체리', '?', '0배', '0배'] },
        ...defaultRows.slice(1),
      ]),
    ).to.throw('Unsupported slot table character.');
    expect(() =>
      slotOddsImage(XP_KO.slotTableHeaders, [
        { ...defaultRows[0], cells: ['체리', '10000000000000%', '0배', '0배'] },
        ...defaultRows.slice(1),
      ]),
    ).to.throw('Slot table value exceeds its column.');
  });

  it('renders grouped multipliers in the probability image without changing odds or technical IDs', () => {
    const config = defaultGameSettings('slots');
    config.outcomes.forEach((item) => {
      item.pairMultiplierMilli = 1000000;
      item.multiplierMilli = 1000000;
    });
    const before = structuredClone(config);
    expectImage(
      config,
      defaultRows.map((row) => ({
        ...row,
        cells: row.cells.map((cell, index) =>
          index < 2 ? cell : cell.replace(/^[\d.]+배/, '1,000배'),
        ),
      })),
    );
    const result = slotOddsReply({
      id: 1234567,
      settingsVersion: 1234,
      amountXp: 1000,
      config,
    });
    expect(result.files[0].name).to.equal('slots-odds-1234567-v1234.png');
    expect(config).to.deep.equal(before);
  });

  it('shows match probabilities even with disabled rewards or zero-weight symbols', () => {
    const config = defaultGameSettings('slots');
    config.outcomes[0].pairMultiplierMilli = 0;
    const expected = structuredClone(defaultRows);
    expected[0].cells[2] = '0배 (43.2%)';
    expectImage(config, expected);
    config.outcomes.forEach((item, index) => {
      item.weight = index === 1 ? 10000 : 0;
    });
    expectImage(config, [
      { symbol: 'cherry', cells: ['체리', '0%', '0배 (0%)', '1.6배 (0%)'] },
      {
        symbol: 'lemon',
        cells: ['레몬', '100%', '0.96배 (0%)', '2.1배 (100%)'],
      },
      { symbol: 'seven', cells: ['세븐', '0%', '7.76배 (0%)', '50배 (0%)'] },
    ]);
  });

  it('fits maximum-length reward and probability labels across extreme configured weights', () => {
    for (const weight of [0, 1, 3333, 5000, 6667, 9999, 10000]) {
      const config = defaultGameSettings('slots');
      config.outcomes.forEach((item, index) => {
        item.weight = [weight, 10000 - weight, 0][index];
        item.pairMultiplierMilli = 999993;
        item.multiplierMilli = 999994;
      });
      const image = PNG.sync.read(reply(config).files[0].attachment);
      expect([image.width, image.height]).to.deep.equal([880, 256]);
    }
  });

  it('preserves historical probability math without changing the original config, while current tables reject retired modes', () => {
    const legacy = {
      ...defaultGameSettings('slots'),
      mode: 'basic',
      outcomes: basicOutcomes('slots'),
    };
    const before = structuredClone(legacy);
    const odds = slotOdds(legacy, 1);
    expect(odds.blankProbability).to.equal(0.75);
    expect(odds.actualRtp).to.equal(94);
    expect(() => table(legacy, 1)).to.throw('INVALID_SETTINGS');
    expect(legacy).to.deep.equal(before);
    const reels = defaultGameSettings('slots');
    reels.outcomes.forEach((item) => {
      delete item.pairMultiplierMilli;
    });
    expect(slotOdds(reels, 1).blankProbability).to.equal(0.739688448);
    expect(slotOdds(reels, 1).actualRtp).to.equal(
      slotOdds(reels, 1).theoreticalRtp,
    );
  });

  it('rejects invalid snapshot quantities instead of rendering misleading probabilities', () => {
    for (const amount of [0, -1, Number.NaN, 1.5])
      expect(() => slotOdds(defaultGameSettings('slots'), amount)).to.throw(
        'INVALID_SETTINGS',
      );
    const invalid = defaultGameSettings('slots');
    invalid.outcomes[0].weight = -1;
    expect(() => table(invalid)).to.throw('INVALID_SETTINGS');
  });

  it('keeps compact XP fields, adds the matching table button only to settled games and preserves the slot image', () => {
    for (const game of ['slots', 'wheel']) {
      const result = {
        game,
        id: 42,
        userId: '123456789012345678',
        reels: ['cherry', 'lemon', 'cherry'],
        outcome: game === 'slots' ? 'cherry' : 'blank',
        multiplierMilli: 500,
        matchCount: 2,
        amountXp: 1000,
        payoutXp: 500,
        netXp: -500,
        profile: { xp: 9500 },
        rtp: 50,
        display: {
          items: [
            {
              id: 'blank',
              name: '꽝',
              emoji: '💀',
              multiplierMilli: 0,
              weight: 1,
            },
            {
              id: 'reward',
              name: '보상',
              emoji: '⭐',
              multiplierMilli: 1000,
              weight: 1,
            },
          ],
        },
      };
      const reply = gameReply(result);
      expect(reply.embeds[0]).not.to.have.property('fields');
      expect(reply.embeds[0].description).not.to.include(
        XP_KO.gameSymbolsLabel,
      );
      expect(reply.embeds[0].description).not.to.include(XP_KO.gameBetLabel);
      expect(reply.embeds[0].description).not.to.include(XP_KO.gamePayoutLabel);
      expect(field(reply.embeds[0], XP_KO.gameNetLabel)).to.equal('-500 xp');
      expect(reply.components).to.have.length(1);
      expect(reply.components[0].components[0]).to.include({
        custom_id: `xe:${game === 'slots' ? 'slot' : 'wheel'}-table:42`,
        label: game === 'slots' ? XP_KO.slotOddsButton : XP_KO.wheelOddsButton,
      });
      expect(gameReply(result, { interrupted: true }).components).to.deep.equal(
        reply.components,
      );
      if (game === 'slots')
        expect(reply.embeds[0].title).to.equal('🎰 슬롯 | 1,000xp | ×0.5');
      if (game === 'slots')
        expect(reply.embeds[0].image.url).to.equal(
          'attachment://slots-42-result.png',
        );
      for (const frame of gameAnimationFrames(result)) {
        expect(frame.components).to.deep.equal([]);
        if (game === 'slots')
          expect(frame.embeds[0].title).to.equal(
            '🎰 슬롯 | 1,000xp | 돌리는 중…',
          );
      }
    }
  });

  it('uses only the actual bet and multiplier in partial-return, blank and jackpot titles and in slot text recovery', () => {
    for (const [multiplierMilli, reels, expected] of [
      [960, ['lemon', 'lemon', 'cherry'], '🎰 슬롯 | 1,000xp | ×0.96'],
      [0, ['cherry', 'lemon', 'seven'], '🎰 슬롯 | 1,000xp | ×0'],
      [50000, ['seven', 'seven', 'seven'], '🎰 슬롯 | 1,000xp | ×50'],
    ]) {
      const result = {
        game: 'slots',
        id: 1,
        userId: '123456789012345678',
        amountXp: 1000,
        multiplierMilli,
        reels,
        outcome: reels[0],
        matchCount: multiplierMilli === 50000 ? 3 : 2,
        payoutXp: multiplierMilli,
        netXp: multiplierMilli - 1000,
        profile: { xp: 100000 },
      };
      expect(gameReply(result).embeds[0].title).to.equal(expected);
      expect(XP_KO.gameCompactResult(result).split('\n')[0]).to.equal(expected);
    }
  });

  it('lists current wheel probabilities and only the named jackpot multiplier below them', () => {
    const config = defaultGameSettings('wheel');
    config.outcomes.forEach((item, index) => {
      item.name = ['꽝', '2배', '4배', '잭팟'][index];
      item.emoji = ['💀', '⭐', '🔥', '🎊'][index];
      item.weight = [7500, 2000, 499, 1][index];
    });
    config.outcomes[3].multiplierMilli = 50125;
    const before = structuredClone(config);
    const result = wheelOddsReply({ config });
    expect(result.embeds[0].title).to.equal('돌림판 확률표');
    expect(result.embeds[0].description).to.equal(
      '💀 꽝 · 75%\n⭐ 2배 · 20%\n🔥 4배 · 4.99%\n🎊 잭팟 · 0.01%\n\n**잭팟 배율:** ×50.125',
    );
    expect(result.embeds[0].footer.text).to.equal('현재 설정 기준');
    expect(result.embeds[0]).not.to.have.property('image');
    expect(result.embeds[0]).not.to.have.property('fields');
    expect(result.allowedMentions).to.deep.equal({ parse: [] });
    for (const key of ['files', 'attachments', 'components'])
      expect(result[key]).to.deep.equal([]);
    expect(config).to.deep.equal(before);
  });

  it('includes disabled wheel items at zero percent and supports all 25 escaped item names', () => {
    const config = defaultGameSettings('wheel');
    config.outcomes.forEach((item, index) => {
      item.weight = index === 0 ? 10000 : 0;
    });
    const description = wheelOddsReply({ config }).embeds[0].description;
    expect(description.split('\n')[0]).to.equal('💀 꽝 · 100%');
    expect(description.split('\n').slice(1)).to.have.length(3);
    expect(
      description
        .split('\n')
        .slice(1)
        .every((line) => line.endsWith(' · 0%')),
    ).to.equal(true);
    config.outcomes = Array.from({ length: 25 }, (_, index) => ({
      id: `item_${index}`,
      name: '*'.repeat(32),
      emoji: '⭐',
      weight: 400,
      multiplierMilli: 0,
    }));
    const full = wheelOddsReply({ config }).embeds[0].description;
    expect(full.split('\n')).to.have.length(25);
    expect(full.split('\n')[0]).to.equal(
      `⭐ ${escapeMarkdown('*'.repeat(32))} · 4%`,
    );
    expect(full.length).to.be.lessThan(4096);
  });

  it('normalizes legacy relative wheel weights without hiding a positive rare-item probability', () => {
    const config = {
      ...defaultGameSettings('wheel'),
      mode: 'advanced',
      outcomes: [
        { id: 'blank', weight: 1, multiplierMilli: 0 },
        { id: 'one', weight: 999999, multiplierMilli: 0 },
      ],
    };
    const before = structuredClone(config);
    const lines = wheelOddsReply({ config }).embeds[0].description.split('\n');
    expect(lines[0]).to.equal('💀 꽝 · 0.0001%');
    expect(lines[1]).to.match(/ · 99\.9999%$/);
    expect(config).to.deep.equal(before);
  });

  it('rejects invalid wheel probabilities instead of displaying a misleading table', () => {
    expect(() => wheelOddsReply({ config: null })).to.throw('INVALID_SETTINGS');
    for (const weight of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      const config = defaultGameSettings('wheel');
      config.outcomes[0].weight = weight;
      expect(() => wheelOddsReply({ config })).to.throw('INVALID_SETTINGS');
    }
    const config = defaultGameSettings('wheel');
    config.outcomes.forEach((item) => {
      item.weight = 0;
    });
    expect(() => wheelOddsReply({ config })).to.throw('INVALID_SETTINGS');
  });
});
