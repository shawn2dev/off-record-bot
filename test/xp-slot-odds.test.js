import { expect } from 'chai';
import { describe, it } from 'mocha';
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
} from '../src/xp-game-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { slotOddsImage } from '../src/xp-slot-image.js';

describe('Compact game results and current slot probability tables', () => {
  const reply = (config = defaultGameSettings('slots'), amountXp = 1000) =>
    slotOddsReply({ id: 42, settingsVersion: 7, amountXp, config });
  const table = (config, amountXp) => reply(config, amountXp).embeds[0];
  const field = (embed, label) =>
    embed.fields.find((item) => item.name === label).value;
  const defaultRows = [
    { symbol: 'cherry', cells: ['체리', '60%', '0.5배', '1.6배'] },
    { symbol: 'lemon', cells: ['레몬', '35.36%', '0.96배', '2.1배'] },
    { symbol: 'seven', cells: ['세븐', '4.64%', '7.76배', '50배'] },
  ];
  const expectImage = (config, expected) =>
    expect(
      reply(config).files[0].attachment.equals(
        slotOddsImage(XP_KO.slotTableHeaders, expected),
      ),
    ).to.equal(true);

  it('shows four compact table columns with a separately rounded blank probability and integer theoretical RTP', () => {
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
    expect(result.content).to.equal(XP_KO.slotArtCredit);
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
    expected[0].cells[3] = '1.61배';
    expected[1].cells[2] = '0.97배';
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
    expected[0].cells[2] = '0.1배';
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
    expect([image.width, image.height]).to.deep.equal([720, 256]);
    const color = (x, y) => [
      ...image.data.subarray(
        (y * image.width + x) * 4,
        (y * image.width + x) * 4 + 4,
      ),
    ];
    for (const x of [0, 119, 319, 519, 719])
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

  it('keeps only net and balance XP fields in slots/wheel, adds a table button only to settled slots and preserves the result image', () => {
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
            { id: 'blank', name: '꽝', emoji: '💀', multiplierMilli: 0 },
            { id: 'reward', name: '보상', emoji: '⭐', multiplierMilli: 1000 },
          ],
        },
      };
      const reply = gameReply(result);
      const names = reply.embeds[0].fields.map((item) => item.name);
      expect(names).not.to.include(XP_KO.gameSymbolsLabel);
      expect(names).not.to.include(XP_KO.gameBetLabel);
      expect(names).not.to.include(XP_KO.gamePayoutLabel);
      expect(field(reply.embeds[0], XP_KO.gameNetLabel)).to.equal('-500 xp');
      expect(reply.components).to.have.length(game === 'slots' ? 1 : 0);
      if (game === 'slots')
        expect(reply.embeds[0].title).to.equal('🎰 슬롯 | 1000xp | ×0.5');
      if (game === 'slots')
        expect(reply.embeds[0].image.url).to.equal(
          'attachment://slots-42-result.png',
        );
      for (const frame of gameAnimationFrames(result)) {
        expect(frame.components).to.deep.equal([]);
        if (game === 'slots')
          expect(frame.embeds[0].title).to.equal(
            '🎰 슬롯 | 1000xp | 돌리는 중…',
          );
      }
    }
  });

  it('uses only the actual bet and multiplier in partial-return, blank and jackpot titles and in slot text recovery', () => {
    for (const [multiplierMilli, reels, expected] of [
      [960, ['lemon', 'lemon', 'cherry'], '🎰 슬롯 | 1000xp | ×0.96'],
      [0, ['cherry', 'lemon', 'seven'], '🎰 슬롯 | 1000xp | ×0'],
      [50000, ['seven', 'seven', 'seven'], '🎰 슬롯 | 1000xp | ×50'],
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
});
