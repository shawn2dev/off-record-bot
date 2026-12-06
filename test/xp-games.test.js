import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
  defaultGameSettings,
  drawGame,
  gameItems,
  gameRtp,
  validateGameSettings,
  validGameEmoji,
} from '../src/xp-games.js';
import { gameAnimationFrames, gameReply } from '../src/xp-game-ui.js';

describe('Manual game probabilities and immutable visual results', () => {
  it('draws three independent slot symbols, rewards only triples and preserves integer milli payouts', () => {
    const config = defaultGameSettings('slots');
    expect(validateGameSettings('slots', config).targetRtp).to.equal(94);
    for (const [tickets, outcome, payoutMilli] of [
      [[0, 5999, 0], 'cherry', 4000],
      [[6000, 7999, 6000], 'lemon', 4500],
      [[8000, 9999, 8000], 'seven', 5000],
      [[0, 0, 6000], 'lose', 0],
      [[0, 6000, 8000], 'lose', 0],
    ]) {
      let index = 0;
      const result = drawGame('slots', config, 1, null, (total) => {
        expect(total).to.equal(10000);
        return tickets[index++];
      });
      expect(index).to.equal(3);
      expect(result).to.include({ outcome, payoutMilli });
      expect(result.reels).to.have.length(3);
    }
    expect(() => drawGame('slots', config, 1, null, () => 10000)).to.throw(
      'INVALID_RANDOM',
    );
  });

  it('honors changed appearance weights and rejects invalid totals, identities and excessive RTP', () => {
    const config = defaultGameSettings('slots');
    config.outcomes = config.outcomes.map((item, index) => ({
      ...item,
      weight: [5000, 3000, 2000][index],
    }));
    expect(validateGameSettings('slots', config).targetRtp).to.equal(
      gameRtp('slots', config),
    );
    expect(drawGame('slots', config, 1, null, () => 5000).outcome).to.equal(
      'lemon',
    );
    for (const mutate of [
      (next) => {
        next.outcomes[0].weight += 1;
      },
      (next) => {
        next.outcomes[0].id = 'unknown';
      },
      (next) => {
        next.outcomes[0].weight = 0.01;
      },
      (next) => {
        next.outcomes.forEach((item) => {
          item.multiplierMilli = 1000000;
        });
      },
    ]) {
      const next = structuredClone(config);
      mutate(next);
      expect(() => validateGameSettings('slots', next)).to.throw(
        'INVALID_SETTINGS',
      );
    }
  });

  it('adds named wheel items, allows zero-probability items and never selects them or caps against them', () => {
    const config = defaultGameSettings('wheel');
    config.outcomes.push({
      id: 'extra',
      name: '특별 보상',
      emoji: '🎁',
      weight: 0,
      multiplierMilli: 1000000,
    });
    expect(validateGameSettings('wheel', config).targetRtp).to.equal(94);
    expect(drawGame('wheel', config, 1000, null, () => 9999).outcome).to.equal(
      'eight',
    );
    config.outcomes[0].weight -= 100;
    config.outcomes.at(-1).weight = 100;
    config.outcomes.at(-1).multiplierMilli = 1000;
    validateGameSettings('wheel', config);
    expect(drawGame('wheel', config, 1, null, () => 9999).outcome).to.equal(
      'extra',
    );
    expect(gameItems('wheel', config).at(-1).name).to.equal('특별 보상');
  });

  it('validates wheel item names, emoji codes, row limits and required metadata', () => {
    for (const value of [
      '🍒',
      '7️⃣',
      '👨‍👩‍👧‍👦',
      '<:custom:123456789012345678>',
      '<a:custom:123456789012345678>',
    ])
      expect(validGameEmoji(value)).to.equal(true);
    for (const value of [
      '',
      'text',
      '🎁text',
      '🎁🎁',
      '@everyone',
      '<:bad:invalid>',
    ])
      expect(validGameEmoji(value)).to.equal(false);
    for (const patch of [
      { name: '' },
      { name: 'x'.repeat(33) },
      { name: 'line\nbreak' },
      { emoji: 'text' },
      { weight: -1 },
      { unknown: true },
    ]) {
      const next = defaultGameSettings('wheel');
      Object.assign(next.outcomes[0], patch);
      expect(() => validateGameSettings('wheel', next)).to.throw(
        'INVALID_SETTINGS',
      );
    }
    const next = defaultGameSettings('wheel');
    delete next.outcomes[0].emoji;
    expect(() => validateGameSettings('wheel', next)).to.throw(
      'INVALID_SETTINGS',
    );
  });

  const result = (game) => {
    const config = defaultGameSettings(game);
    const drawn = drawGame(game, config, 10, null, () => 8000);
    return {
      id: 1,
      userId: '222222222222222222',
      game,
      ...drawn,
      amountXp: 10,
      payoutXp: drawn.payoutMilli / 1000,
      netXp: drawn.payoutMilli / 1000 - 10,
      profile: { xp: 100 },
      display: { items: gameItems(game, config) },
    };
  };
  it('progressively stops slot reels at the settled symbols and hides money values until the final frame', () => {
    const value = result('slots');
    const frames = gameAnimationFrames(value).map((frame) => frame.embeds[0]);
    expect(frames).to.have.length(6);
    expect(frames[2].fields[0].value).to.equal('7️⃣');
    expect(
      frames[4].fields.slice(0, 2).map((field) => field.value),
    ).to.deep.equal(['7️⃣', '7️⃣']);
    expect(frames.every((frame) => frame.fields.length === 3)).to.equal(true);
    const final = gameReply(value);
    expect(
      final.embeds[0].fields.slice(0, 3).map((field) => field.value),
    ).to.deep.equal(['7️⃣', '7️⃣', '7️⃣']);
    expect(final.embeds[0].title).to.include('×5');
    expect(final.allowedMentions.parse).to.deep.equal([]);
  });

  it('moves the wheel highlight repeatedly and ends on the settled item with escaped names and no pings', () => {
    const value = result('wheel');
    value.display.items[2].name = '**보상** @everyone';
    const frames = gameAnimationFrames(value);
    expect(
      new Set(
        frames.map((frame) => frame.embeds[0].description.match(/▶ (.+) ◀/)[1]),
      ).size,
    ).to.be.greaterThan(1);
    expect(gameReply(value).embeds[0].description).to.include(
      '▶ **🔥 \\*\\*보상\\*\\* @everyone · ×1.88** ◀',
    );
    expect(gameReply(value).allowedMentions.parse).to.deep.equal([]);
    expect(
      gameReply(value, { interrupted: true }).embeds[0].footer.text,
    ).to.include('처리는 완료');
  });
});
