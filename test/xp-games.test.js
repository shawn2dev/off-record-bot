import { Buffer } from 'node:buffer';
import { expect } from 'chai';
import { describe, it } from 'mocha';
import { PNG } from 'pngjs';
import { GifReader } from 'omggif';
import { MessagePayload } from 'discord.js';
import { performance } from 'node:perf_hooks';
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from 'node:timers/promises';
import { handleXpInteraction } from '../src/xp-bot.js';
import {
  basicOutcomes,
  defaultGameSettings,
  drawGame,
  gameItems,
  gameRtp,
  SLOT_ANIMATION_FRAME_COUNT,
  legacySlotReels,
  validateGameSettings,
  validateWheelAnimationFrames,
  validGameEmoji,
  wheelAnimationFrames,
} from '../src/xp-games.js';
import {
  gameAnimationFrames,
  gameAnimationFramesAsync,
  gameReply,
  gameReplyAsync,
  uploadedSlotAttachment,
} from '../src/xp-game-ui.js';
import encodedArtwork from '../src/xp-slot-art.js';
import { slotAnimationImage, slotImage } from '../src/xp-slot-image.js';
import {
  WHEEL_ANIMATION_MS,
  wheelFrames,
  wheelLabel,
  wheelSegments,
  wheelRotation,
  wheelStopAngle,
} from '../src/xp-wheel-image.js';

const cellColors = {
  gray: [73, 78, 87],
  green: [44, 159, 90],
  red: [201, 75, 84],
};
const pixel = (image, x, y) => [
  ...image.data.subarray(
    (y * image.width + x) * 4,
    (y * image.width + x) * 4 + 4,
  ),
];
const assertCell = (image, index, symbol, color) => {
  const left = 8 + index * 72;
  expect(pixel(image, left + 4, 40)).to.deep.equal([...color, 255]);
  const artwork = PNG.sync.read(Buffer.from(encodedArtwork[symbol], 'base64'));
  for (const [x, y] of [
    [10, 10],
    [24, 24],
    [36, 36],
  ]) {
    const rgba = pixel(artwork, Math.floor(x * 1.5), Math.floor(y * 1.5));
    const alpha = rgba[3] / 255;
    const expected = color.map((channel, channelIndex) =>
      Math.round(rgba[channelIndex] * alpha + channel * (1 - alpha)),
    );
    expect(pixel(image, left + 8 + x, 16 + y)).to.deep.equal([
      ...expected,
      255,
    ]);
  }
};

describe('Manual game probabilities and immutable visual results', () => {
  it('varies wheel highlight paths independently from the financial draw and preserves payout odds', () => {
    const config = defaultGameSettings('wheel');
    const patterns = new Set();
    for (let seed = 0; seed < 20; seed += 1) {
      let financialCalls = 0;
      let visualCalls = 0;
      const value = drawGame(
        'wheel',
        config,
        10,
        null,
        (total) => {
          expect(total).to.equal(10000);
          financialCalls += 1;
          return 8000;
        },
        (size) => (seed + visualCalls++) % size,
      );
      expect(value).to.include({
        outcome: 'two',
        multiplierMilli: 1880,
        payoutMilli: 19000,
      });
      expect(financialCalls).to.equal(1);
      expect(visualCalls).to.equal(4);
      expect(
        validateWheelAnimationFrames(value.wheelFrames, config.outcomes),
      ).to.equal(value.wheelFrames);
      patterns.add(value.wheelFrames.join(','));
    }
    expect(patterns.size).to.be.greaterThan(5);
    expect(gameRtp('wheel', config)).to.equal(94);
    expect(() =>
      drawGame(
        'wheel',
        config,
        10,
        null,
        () => 0,
        () => 4,
      ),
    ).to.throw('INVALID_RANDOM');
  });

  it('avoids adjacent and consecutive starting highlights for every wheel size, including two items', () => {
    for (const size of [2, 4, 25]) {
      const items = Array.from({ length: size }, (_, index) => ({
        id: `item-${index}`,
      }));
      let previous;
      for (let round = 0; round < 10; round += 1) {
        const frames = wheelAnimationFrames(items, () => 0, previous?.[0]);
        expect(frames).to.have.length(4);
        expect(
          frames.every((id, index) => index === 0 || id !== frames[index - 1]),
        ).to.equal(true);
        if (previous) {
          expect(frames[0]).not.to.equal(previous[0]);
          expect(frames).not.to.deep.equal(previous);
        }
        previous = frames;
      }
    }
    const items = defaultGameSettings('wheel').outcomes;
    const disabled = { id: 'disabled', weight: 0, multiplierMilli: 0 };
    expect(
      wheelAnimationFrames([...items, disabled], (size) => size - 1)[0],
    ).to.equal('disabled');
    expect(() => wheelAnimationFrames(items.slice(0, 1))).to.throw(
      'At least two',
    );
    for (const frames of [
      null,
      [],
      ['unknown', 'one', 'two', 'eight', 'blank', 'one'],
      ['blank', 'blank', 'two', 'eight', 'blank', 'one'],
    ])
      expect(() => validateWheelAnimationFrames(frames, items)).to.throw(
        'Invalid settled wheel animation.',
      );
  });

  it('draws three independent slot symbols and rewards pairs and triples with integer XP payouts', () => {
    const config = defaultGameSettings('slots');
    expect(validateGameSettings('slots', config).targetRtp).to.equal(94);
    for (const [tickets, outcome, payoutMilli] of [
      [[0, 5999, 0], 'cherry', 16000],
      [[6000, 9535, 6000], 'lemon', 21000],
      [[9536, 9999, 9536], 'seven', 500000],
      [[0, 0, 6000], 'cherry', 5000],
      [[0, 6000, 9536], 'lose', 0],
    ]) {
      let index = 0;
      const result = drawGame(
        'slots',
        config,
        10,
        null,
        (total) => {
          expect(total).to.equal(10000);
          return tickets[index++];
        },
        () => {
          throw new Error('Real reels must not use visual RNG.');
        },
      );
      expect(index).to.equal(3);
      expect(result).to.include({ outcome, payoutMilli });
      expect(result.reels).to.have.length(3);
    }
    expect(() => drawGame('slots', config, 10, null, () => 10000)).to.throw(
      'INVALID_RANDOM',
    );
  });

  it('varies all six legacy losing permutations without consuming financial RNG or changing losses', () => {
    const config = {
      ...defaultGameSettings('slots'),
      mode: 'basic',
      outcomes: basicOutcomes('slots'),
    };
    const patterns = new Set();
    for (let first = 0; first < 3; first += 1) {
      for (let second = 0; second < 2; second += 1) {
        const tickets = [first, second];
        let financialCalls = 0;
        const value = drawGame(
          'slots',
          config,
          10,
          null,
          (total) => {
            expect(total).to.equal(100);
            financialCalls += 1;
            return 0;
          },
          (size) => {
            expect(size).to.equal(tickets.length === 2 ? 3 : 2);
            return tickets.shift();
          },
        );
        expect(financialCalls).to.equal(1);
        expect(tickets).to.deep.equal([]);
        expect(value).to.include({
          outcome: 'lose',
          payoutMilli: 0,
          multiplierMilli: 0,
        });
        expect(new Set(value.reels).size).to.equal(3);
        patterns.add(value.reels.join(','));
      }
    }
    expect(patterns.size).to.equal(6);
    for (const ticket of [75, 95]) {
      const value = drawGame(
        'slots',
        config,
        10,
        null,
        () => ticket,
        () => 0,
      );
      expect(value).to.include(
        ticket === 75
          ? { outcome: 'pair', multiplierMilli: 2820, payoutMilli: 28000 }
          : { outcome: 'triple', multiplierMilli: 7520, payoutMilli: 75000 },
      );
    }
  });

  it('varies eighteen paid pair layouts and three triple symbols while keeping zero-payout outcome semantics', () => {
    const pairs = new Set();
    for (let matched = 0; matched < 3; matched += 1) {
      for (let other = 0; other < 2; other += 1) {
        for (let position = 0; position < 3; position += 1) {
          const tickets = [matched, other, position];
          const reels = legacySlotReels('pair', 2820, () => tickets.shift());
          expect(new Set(reels).size).to.equal(2);
          expect(
            reels.filter((id) => id === ['cherry', 'lemon', 'seven'][matched]),
          ).to.have.length(2);
          pairs.add(reels.join(','));
        }
      }
    }
    expect(pairs.size).to.equal(18);
    const triples = [0, 1, 2].map((index) =>
      legacySlotReels('triple', 7520, () => index),
    );
    expect(new Set(triples.map((reels) => reels.join(','))).size).to.equal(3);
    expect(triples.every((reels) => new Set(reels).size === 1)).to.equal(true);
    expect(new Set(legacySlotReels('pair', 0, () => 0)).size).to.equal(2);
    expect(new Set(legacySlotReels('triple', 0, () => 0)).size).to.equal(1);
    for (const invalid of [-1, 3, 0.5, NaN])
      expect(() => legacySlotReels('lose', 0, () => invalid)).to.throw(
        'INVALID_RANDOM',
      );
  });

  it('honors changed appearance weights and rejects invalid totals, identities and excessive RTP', () => {
    const config = defaultGameSettings('slots');
    config.outcomes = config.outcomes.map((item, index) => ({
      ...item,
      weight: [5500, 4400, 100][index],
    }));
    expect(validateGameSettings('slots', config).targetRtp).to.equal(
      gameRtp('slots', config),
    );
    expect(drawGame('slots', config, 10, null, () => 5500).outcome).to.equal(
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
    const drawn = drawGame(game, config, 10, null, () =>
      game === 'slots' ? 9999 : 8000,
    );
    return {
      id: 1,
      userId: '222222222222222222',
      game,
      ...drawn,
      amountXp: 10,
      payoutXp: drawn.payoutMilli / 1000,
      netXp: drawn.payoutMilli / 1000 - 10,
      profile: { xp: 100 },
      rtp: gameRtp(game, config),
      display: { items: gameItems(game, config) },
    };
  };
  for (const game of ['slots', 'wheel']) {
    it(`acknowledges another command during ${game} rendering and preserves every output byte`, async () => {
      const value = result(game);
      let completed = false;
      let acknowledgedAt;
      let completedAtAcknowledgement;
      const start = performance.now();
      const rendering = gameAnimationFramesAsync(value).then((response) => {
        completed = true;
        return response;
      });
      const command = {
        id: '333333333333333333',
        guildId: '111111111111111111',
        user: { id: value.userId },
        commandName: '프로필',
        isChatInputCommand: () => true,
        deferReply: async () => {
          command.deferred = true;
          acknowledgedAt = performance.now() - start;
          completedAtAcknowledgement = completed;
        },
        editReply: async () => {},
      };
      await nextTurn();
      await delay(1);
      await handleXpInteraction(
        command,
        {
          database: {
            prepare: () => ({ run: () => ({ lastInsertRowid: 1 }) }),
          },
        },
        { guildId: command.guildId, active: false },
      );
      const response = await rendering;
      expect(completedAtAcknowledgement).to.equal(false);
      expect(acknowledgedAt).to.be.lessThan(500);
      expect(response).to.deep.equal(gameAnimationFrames(value));
      expect(await gameReplyAsync(value)).to.deep.equal(gameReply(value));
    });

    it(`cancels ${game} image work between frames without changing the prepared result`, async () => {
      const value = result(game);
      const snapshot = structuredClone(value);
      const controller = new AbortController();
      const rendering = gameAnimationFramesAsync(value, {
        signal: controller.signal,
      }).then(
        () => {
          throw new Error('Cancelled image rendering succeeded.');
        },
        (error) => {
          expect(error.name).to.equal('AbortError');
        },
      );
      await delay(1);
      controller.abort();
      await rendering;
      expect(value).to.deep.equal(snapshot);
    });
  }
  it('stops one reel after each of three spins in a fixed-canvas GIF lasting exactly 2.25 seconds', () => {
    const value = result('slots');
    const snapshot = structuredClone(value);
    const frames = gameAnimationFrames(value);
    expect(frames).to.have.length(1);
    const animated = frames[0];
    expect(animated.files[0].name).to.equal('slots-1-spin.gif');
    expect(animated.embeds[0]).not.to.have.property('fields');
    const gif = new GifReader(animated.files[0].attachment);
    expect([gif.width, gif.height]).to.deep.equal([224, 80]);
    expect(gif.numFrames()).to.equal(SLOT_ANIMATION_FRAME_COUNT * 3 + 1);
    expect(gif.loopCount()).to.equal(null);
    expect(
      Array.from(
        { length: gif.numFrames() },
        (_, index) => gif.frameInfo(index).delay,
      ).reduce((sum, delay) => sum + delay * 10, 0),
    ).to.equal(2250);
    const expected = [
      ['cherry', 'lemon', 'seven'],
      ['seven', 'seven', 'cherry'],
      ['seven', 'seven', 'lemon'],
    ];
    for (let index = 0; index < gif.numFrames(); index += 1) {
      const finalFrame = index === SLOT_ANIMATION_FRAME_COUNT * 3;
      const step = Math.floor(index / 3);
      const motionBlur = [0, 6, 12][index % 3];
      expect(gif.frameInfo(index)).to.include({
        x: 0,
        y: 0,
        width: 224,
        height: 80,
        delay: finalFrame ? 0 : index % 3 === 0 ? 45 : 15,
        transparent_index: 0,
      });
      const image = {
        width: gif.width,
        height: gif.height,
        data: Buffer.alloc(gif.width * gif.height * 4),
      };
      gif.decodeAndBlitFrameRGBA(index, image.data);
      expect([image.width, image.height]).to.deep.equal([224, 80]);
      expect(pixel(image, 0, 0)[3]).to.equal(0);
      expect(pixel(image, 8, 8)[3]).to.equal(0);
      expect(pixel(image, 76, 40)[3]).to.equal(0);
      for (let cell = 0; cell < 3; cell += 1)
        expect(pixel(image, 12 + cell * 72, 40)).to.deep.equal([
          ...(finalFrame ? cellColors.green : cellColors.gray),
          255,
        ]);
      const png = PNG.sync.read(
        finalFrame
          ? gameReply(value).files[0].attachment
          : slotImage(expected[step], {
              spinning: true,
              won: true,
              motionBlur,
              moving: [0, 1, 2].map((cell) => step < cell + 1),
            }),
      );
      if (!finalFrame && motionBlur === 0)
        expected[step].forEach((id, cell) =>
          assertCell(png, cell, id, cellColors.gray),
        );
      let difference = 0;
      let channels = 0;
      for (let offset = 0; offset < png.data.length; offset += 4) {
        if (png.data[offset + 3] !== 255) continue;
        for (let channel = 0; channel < 3; channel += 1) {
          difference += Math.abs(
            png.data[offset + channel] - image.data[offset + channel],
          );
          channels += 1;
        }
      }
      expect(difference / channels).to.be.lessThan(3);
    }
    const final = gameReply(value);
    for (const reply of [...frames, final]) {
      expect(reply.content).to.equal('');
      expect(reply.embeds[0]).not.to.have.property('footer');
      expect(JSON.stringify(reply.embeds)).not.to.match(
        /출처|https?:\/\/|Twemoji|Twitter|CC BY/,
      );
    }
    expect(
      gameReply(value, { interrupted: true }).embeds[0].footer.text,
    ).to.equal('연출이 중단되었지만 결과 확정과 경험치 처리는 완료되었습니다.');
    for (const reply of [...frames, final])
      expect(reply.files[0]).not.to.have.property('description');
    const image = PNG.sync.read(final.files[0].attachment);
    [0, 1, 2].forEach((cell) =>
      assertCell(image, cell, 'seven', cellColors.green),
    );
    expect(final.embeds[0]).not.to.have.property('fields');
    expect(final.embeds[0].description).to.match(
      /\*\*경험치 변동:\*\* [+-]?\d+ xp · \*\*보유 경험치:\*\* \d+ xp/,
    );
    expect(JSON.stringify(final.embeds)).not.to.match(/번째|구간|칸/);
    expect(
      new Set([...frames, final].map((reply) => reply.files[0].name)).size,
    ).to.equal(2);
    expect(
      [...frames, final].every(
        (reply) => reply.files[0].attachment.length < 65536,
      ),
    ).to.equal(true);
    expect(final.embeds[0].title).to.include('×50');
    expect(final.allowedMentions.parse).to.deep.equal([]);
    expect(value).to.deep.equal(snapshot);
    expect(() => slotAnimationImage([])).to.throw('spinning and settled');
  });

  it('blurs moving glyphs vertically without changing stopped symbols, box backgrounds or transparency', () => {
    const reels = ['cherry', 'lemon', 'seven'];
    const sharp = PNG.sync.read(slotImage(reels, { spinning: true }));
    const blurred = PNG.sync.read(
      slotImage(reels, {
        spinning: true,
        motionBlur: 12,
        moving: [false, true, true],
      }),
    );
    for (let y = 0; y < sharp.height; y += 1)
      for (let x = 0; x < sharp.width; x += 1) {
        const before = pixel(sharp, x, y);
        const after = pixel(blurred, x, y);
        expect(after[3]).to.equal(before[3]);
        if (x < 72 || x % 72 < 16 || x % 72 >= 64)
          expect(after).to.deep.equal(before);
      }
    const bounds = (image, cell) => {
      const xs = [],
        ys = [];
      for (let y = 8; y < 72; y += 1)
        for (let x = 16 + cell * 72; x < 64 + cell * 72; x += 1) {
          const rgba = pixel(image, x, y);
          if (
            rgba[3] > 0 &&
            cellColors.gray.some(
              (channel, index) => Math.abs(channel - rgba[index]) > 2,
            )
          ) {
            xs.push(x);
            ys.push(y);
          }
        }
      return {
        left: Math.min(...xs),
        right: Math.max(...xs),
        top: Math.min(...ys),
        bottom: Math.max(...ys),
      };
    };
    for (const cell of [1, 2]) {
      const before = bounds(sharp, cell),
        after = bounds(blurred, cell);
      expect(after.left).to.be.at.least(before.left);
      expect(after.right).to.be.at.most(before.right);
      expect(after.top).to.be.lessThan(before.top);
      expect(after.bottom).to.be.greaterThan(before.bottom);
    }
    for (const options of [
      { motionBlur: -1 },
      { motionBlur: 13 },
      { motionBlur: 1.5 },
      { motionBlur: 6, spinning: false },
      { moving: [] },
      { moving: [true, false, 1] },
    ])
      expect(() => slotImage(reels, { spinning: true, ...options })).to.throw(
        'Invalid slot motion blur.',
      );
  });

  it('renders paid pairs as two green cells and one red cell and every unpaid final as three red cells', () => {
    const reels = ['cherry', 'lemon', 'cherry'];
    const paid = gameReply({
      ...result('slots'),
      outcome: 'pair',
      multiplierMilli: 2820,
      reels,
    });
    const image = PNG.sync.read(paid.files[0].attachment);
    reels.forEach((id, index) =>
      assertCell(
        image,
        index,
        id,
        index === 1 ? cellColors.red : cellColors.green,
      ),
    );
    for (const lostReels of [
      reels,
      ['cherry', 'lemon', 'seven'],
      ['seven', 'seven', 'seven'],
    ]) {
      const lost = gameReply({
        ...result('slots'),
        multiplierMilli: 0,
        reels: lostReels,
      });
      const image = PNG.sync.read(lost.files[0].attachment);
      lostReels.forEach((id, index) =>
        assertCell(image, index, id, cellColors.red),
      );
    }
    expect(() => slotImage(['unknown', 'cherry', 'lemon'])).to.throw(
      'Unknown settled slot',
    );
    expect(() => slotImage(['cherry'])).to.throw('Unknown settled slot');
  });

  it('replaces the GIF with one same-sized embedded PNG and a table button without final symbol text or bet/payout fields', async () => {
    const value = result('slots');
    const initial = gameAnimationFrames(value)[0];
    const settled = gameReply(value);
    expect(settled.files).to.have.length(1);
    expect(settled.files[0].name).to.equal('slots-1-result.png');
    expect(settled.attachments).to.deep.equal([]);
    expect(settled.embeds[0].image.url).to.equal(
      'attachment://slots-1-result.png',
    );
    expect(settled.embeds[0].title).to.include('×50');
    expect(settled.embeds[0].description).to.match(
      /\*\*경험치 변동:\*\* [+-]?\d+ xp · \*\*보유 경험치:\*\* \d+ xp/,
    );
    expect(settled.embeds[0]).not.to.have.property('fields');
    expect(settled.components[0].components[0]).to.include({
      custom_id: 'xe:slot-table:1',
      label: '확률·보상표',
    });
    expect(initial.components).to.deep.equal([]);
    const png = PNG.sync.read(settled.files[0].attachment);
    const gif = new GifReader(initial.files[0].attachment);
    expect([png.width, png.height]).to.deep.equal([gif.width, gif.height]);
    expect([png.width, png.height]).to.deep.equal([224, 80]);
    const upload = MessagePayload.create(
      {
        client: {
          options: { jsonTransformer: (value) => value, enforceNonce: false },
        },
      },
      structuredClone(initial),
    ).resolveBody();
    expect(JSON.stringify(upload.body.attachments)).not.to.include(
      'description',
    );
    const payload = MessagePayload.create(
      {
        client: {
          options: { jsonTransformer: (value) => value, enforceNonce: false },
        },
      },
      { ...settled, attachments: [] },
    ).resolveBody();
    await payload.resolveFiles();
    expect(payload.files).to.have.length(1);
    expect(payload.files[0].name).to.equal('slots-1-result.png');
    expect(payload.files[0].data.equals(settled.files[0].attachment)).to.equal(
      true,
    );
    expect(JSON.parse(JSON.stringify(payload.body.attachments))).to.deep.equal([
      { id: '0' },
    ]);
    expect(payload.body.embeds[0].image.url).to.equal(
      'attachment://slots-1-result.png',
    );
    expect(JSON.stringify(payload.body)).not.to.match(
      /spin\.gif|cdn\.discordapp\.com/,
    );
    expect(JSON.stringify(payload.body.attachments)).not.to.include(
      'description',
    );
  });

  it('acknowledges only the expected Discord CDN embed image in the response channel, independently of attachment metadata', () => {
    const value = result('slots');
    const message = {
      channelId: '666666666666666666',
      attachments: [],
      embeds: [
        {
          image: {
            url: 'https://cdn.discordapp.com/attachments/666666666666666666/700000000000000000/slots-1-spin.gif',
          },
        },
      ],
    };
    expect(uploadedSlotAttachment(value, message)).to.deep.equal({
      id: '700000000000000000',
      name: 'slots-1-spin.gif',
      url: message.embeds[0].image.url,
    });
    for (const invalid of [
      { ...message, embeds: [] },
      { ...message, channelId: '999999999999999999' },
      { ...message, embeds: [{ image: { url: 'not-a-url' } }] },
      {
        ...message,
        embeds: [
          {
            image: {
              url: message.embeds[0].image.url.replace(
                'cdn.discordapp.com',
                'example.com',
              ),
            },
          },
        ],
      },
      {
        ...message,
        embeds: [
          {
            image: {
              url: message.embeds[0].image.url.replace(
                'slots-1-spin.gif',
                'unrelated.gif',
              ),
            },
          },
        ],
      },
    ])
      expect(() => uploadedSlotAttachment(value, invalid)).to.throw(
        'Uploaded slot embed image was not returned.',
      );
  });

  it('keeps historical missing-reel responses stable per round while varying their losing patterns', () => {
    const historical = {
      ...result('slots'),
      outcome: 'lose',
      multiplierMilli: 0,
    };
    delete historical.reels;
    const images = [1, 2, 3, 4, 5, 6].map((id) =>
      gameReply({ ...historical, id }).files[0].attachment.toString('base64'),
    );
    expect(new Set(images).size).to.equal(6);
    expect(
      gameReply(historical).files[0].attachment.toString('base64'),
    ).to.equal(images[0]);
    expect(
      gameReply(historical, { interrupted: true }).files[0].attachment.toString(
        'base64',
      ),
    ).to.equal(images[0]);
    expect(() => gameReply({ ...historical, id: undefined })).to.throw(
      'Invalid settled slot round.',
    );
  });

  it('uses the modern name for a legacy stock wheel item and preserves custom names', () => {
    const value = result('wheel');
    value.display.items[2].name = '두 번째 구간';
    const plain = gameReply(value).embeds[0].description;
    expect(plain).to.include('\n# 🔥 추가 보상 🔥\n');
    expect(plain).not.to.include('두 번째 구간');
    value.display.items[2].name = '나만의 두 번째 구간';
    expect(gameReply(value).embeds[0].description).to.include(
      '\n# 🔥 나만의 두 번째 구간 🔥\n',
    );
  });

  for (const [ticket, heading] of [
    [0, '# 💀 꽝 💀'],
    [8000, '# 🔥 추가 보상 🔥'],
  ]) {
    it(`keeps the wheel wager in the title and ${heading} only in the settled body`, function () {
      this.timeout(15000);
      for (const amount of [1, 100, 333, 1000]) {
        const drawn = drawGame(
          'wheel',
          defaultGameSettings('wheel'),
          amount,
          null,
          () => ticket,
        );
        const value = {
          ...result('wheel'),
          ...drawn,
          amountXp: amount,
          payoutXp: drawn.payoutMilli / 1000,
          netXp: drawn.payoutMilli / 1000 - amount,
        };
        const snapshot = structuredClone(value);
        for (const frame of gameAnimationFrames(value)) {
          expect(frame.embeds[0].title).to.equal(
            `🎡 돌림판 | ${amount.toLocaleString('ko-KR')}xp | 돌리는 중…`,
          );
          expect(frame.embeds[0].description).to.equal(
            `기대수익률: 94%\n**대상:** <@${value.userId}>`,
          );
        }
        for (const options of [{}, { interrupted: true }]) {
          const [embed] = gameReply(value, options).embeds;
          expect(embed.title).to.equal(
            `🎡 돌림판 | ${amount.toLocaleString('ko-KR')}xp`,
          );
          expect(embed.description.split('\n').slice(0, -1)).to.deep.equal([
            '기대수익률: 94%',
            heading,
            `**대상:** <@${value.userId}>`,
          ]);
          expect(embed.description.split('\n').at(-1)).to.match(
            /^\*\*경험치 변동:\*\* .+ xp · \*\*보유 경험치:\*\* .+ xp$/,
          );
        }
        expect(value).to.deep.equal(snapshot);
      }
    });
  }

  it('rounds theoretical wheel RTP using snapshot weights and rejects invalid RTP', () => {
    const value = result('wheel');
    value.display.items.forEach((item) => {
      item.weight = 1;
      item.multiplierMilli = 944;
    });
    value.rtp = gameRtp('wheel', { outcomes: value.display.items });
    expect(gameReply(value).embeds[0].description).to.match(
      /^기대수익률: 94%\n/,
    );
    value.display.items.forEach((item) => {
      item.multiplierMilli = 945;
    });
    value.rtp = gameRtp('wheel', { outcomes: value.display.items });
    expect(gameReply(value).embeds[0].description).to.match(
      /^기대수익률: 95%\n/,
    );
    value.display.items.forEach((item) => {
      item.multiplierMilli = 0;
    });
    value.rtp = gameRtp('wheel', { outcomes: value.display.items });
    expect(gameReply(value).embeds[0].description).to.match(
      /^기대수익률: 0%\n/,
    );
    value.display.items.forEach((item) => {
      item.weight = 0;
    });
    value.rtp = gameRtp('wheel', { outcomes: value.display.items });
    expect(() => gameReply(value)).to.throw('Invalid game return rate.');
  });

  it('moves a pointing arm around a stationary wheel in one GIF and stops on the settled item', function () {
    this.timeout(10000);
    const value = result('wheel');
    value.display.items[2].name = '**보상** @everyone';
    const snapshot = structuredClone(value);
    const frames = gameAnimationFrames(value);
    expect(frames).to.have.length(1);
    const [animated] = frames;
    expect(animated.files[0].name).to.equal('wheel-1-spin.gif');
    expect(animated.embeds[0].image.url).to.equal(
      'attachment://wheel-1-spin.gif',
    );
    expect(animated.embeds[0].description).not.to.include('▶');
    const gif = new GifReader(animated.files[0].attachment);
    expect(gif.loopCount()).to.equal(null);
    expect(gif.numFrames()).to.equal(30);
    const fixedPoints = [
      [178, 340],
      [218, 348],
      [258, 340],
    ];
    let reference;
    const pixels = new Uint8Array(gif.width * gif.height * 4);
    for (let index = 0; index < gif.numFrames(); index += 1) {
      gif.decodeAndBlitFrameRGBA(index, pixels);
      const colors = fixedPoints.map(([x, y]) =>
        Array.from(
          pixels.slice((y * gif.width + x) * 4, (y * gif.width + x) * 4 + 4),
        ),
      );
      if (index === 0) reference = colors;
      else expect(colors).to.deep.equal(reference);
      let armPixels = 0;
      for (let offset = 0; offset < pixels.length; offset += 4)
        if (
          pixels[offset] > 235 &&
          pixels[offset + 1] > 185 &&
          pixels[offset + 1] < 230 &&
          pixels[offset + 2] > 150 &&
          pixels[offset + 2] < 200
        )
          armPixels += 1;
      expect(armPixels).to.be.greaterThan(300);
    }
    expect(
      Array.from(
        { length: gif.numFrames() },
        (_, index) => gif.frameInfo(index).delay * 10,
      ).reduce((sum, delay) => sum + delay, 0),
    ).to.equal(WHEEL_ANIMATION_MS);
    const final = gameReply(value);
    expect(final.content).to.equal('');
    expect(final.files[0].name).to.equal('wheel-1-result.png');
    expect(final.embeds[0].image.url).to.equal(
      'attachment://wheel-1-result.png',
    );
    expect(final.embeds[0].description).to.include(
      '\n# 🔥 \\*\\*보상\\*\\* @everyone 🔥\n',
    );
    expect(final.allowedMentions.parse).to.deep.equal([]);
    expect(
      gameReply(value, { interrupted: true }).embeds[0].footer.text,
    ).to.include('처리는 완료');
    expect(value).to.deep.equal(snapshot);
  });

  it('moves the finger clockwise from the prepared item and lands inside the weighted winning slice', () => {
    for (const count of [1, 2, 4, 25]) {
      const items = Array.from({ length: count }, (_, index) => ({
        id: `item${index}`,
        multiplierMilli: index * 500,
        weight: index + 1,
      }));
      for (let start = 0; start < count; start += 1)
        for (let winner = 0; winner < count; winner += 1)
          for (const [landing, rotation] of [
            [-0.3, 0],
            [0, 2.5],
            [0.3, 6.2],
          ]) {
            const frames = wheelFrames(items, {
              start,
              winner,
              landing,
              rotation,
            });
            const segments = wheelSegments(items, rotation);
            expect(frames[0].fingerAngle).to.be.closeTo(
              segments.find(({ itemIndex }) => itemIndex === start).center,
              1e-9,
            );
            expect(frames.at(-1).stopped).to.equal(true);
            expect(frames.at(-1).stopScale).to.equal(1);
            expect(frames.filter(({ stopped }) => stopped)).to.have.length(1);
            frames.slice(1).forEach((frame, index) => {
              expect(frame.fingerAngle).to.be.at.least(
                frames[index].fingerAngle,
              );
            });
            expect(
              frames.at(-1).fingerAngle - frames[0].fingerAngle,
            ).to.be.greaterThan(Math.PI * 8 - 1e-12);
            expect(wheelStopAngle(items, frames, rotation)).to.equal(winner);
            const steps = frames
              .slice(1)
              .map(
                (frame, index) => frame.fingerAngle - frames[index].fingerAngle,
              );
            const bubble = frames.findIndex(({ stopScale }) => stopScale > 0);
            const cruise = steps.slice(0, bubble);
            cruise.forEach((step) => {
              expect(step).to.be.closeTo(cruise[0], 1e-9);
            });
            expect(
              frames.slice(0, bubble).map(({ delay }) => delay),
            ).to.satisfy((delays) =>
              delays.every((delay) => delay === delays[0]),
            );
            // The finger keeps coasting for a moment after the bubble appears.
            const coast = steps.slice(bubble);
            expect(coast.length).to.be.at.least(3);
            coast.forEach((step, index) => {
              expect(step).to.be.greaterThan(0);
              expect(step).to.be.at.most(
                index === 0 ? cruise[0] : coast[index - 1],
              );
            });
          }
    }
    const rotations = Array.from({ length: 40 }, (_, id) =>
      wheelRotation(id + 1),
    );
    rotations.forEach((rotation) => {
      expect(rotation).to.be.within(0, Math.PI * 2);
    });
    expect(
      new Set(rotations.map((value) => Math.floor(value / (Math.PI / 6)))).size,
    ).to.be.greaterThan(8);
    expect(wheelRotation(7)).to.equal(wheelRotation(7));
    const turned = wheelSegments(
      [
        { id: 'a', multiplierMilli: 0, weight: 1 },
        { id: 'b', multiplierMilli: 1000, weight: 1 },
      ],
      1,
    );
    expect(turned[0].start).to.be.closeTo(-Math.PI / 6 + 1, 1e-12);
    expect(() =>
      wheelSegments([{ id: 'a', multiplierMilli: 0, weight: 1 }], Math.PI * 2),
    ).to.throw('Invalid wheel rotation.');
    expect(() =>
      wheelFrames([{ id: 'a', multiplierMilli: 0, weight: 1 }], {
        start: 0,
        winner: 1,
      }),
    ).to.throw('Invalid wheel stop.');
    expect(wheelLabel(0)).to.equal('꽝');
    expect(wheelLabel(1880)).to.equal('×1.88');
    expect(wheelLabel(1255)).to.equal('×1.25');
    expect(wheelLabel(50000)).to.equal('×50');
  });

  it('sizes slices by probability without giving zero-weight items visible area', () => {
    const items = gameItems('wheel', defaultGameSettings('wheel'));
    const segments = wheelSegments(items);
    items.forEach((_, index) => {
      const area = segments
        .filter(({ itemIndex }) => itemIndex === index)
        .reduce((sum, { start, end }) => sum + end - start, 0);
      expect(area / (Math.PI * 2)).to.be.closeTo(
        [0.5, 0.3, 0.15, 0.05][index],
        1e-12,
      );
    });
    const disabled = { id: 'disabled', weight: 0, multiplierMilli: 1000 };
    const withDisabled = [items[0], disabled, ...items.slice(1)];
    const disabledSegment = wheelSegments(withDisabled).find(
      ({ itemIndex }) => itemIndex === 1,
    );
    expect(disabledSegment.end).to.equal(disabledSegment.start);
    expect(() => wheelFrames(withDisabled, { start: 0, winner: 1 })).to.throw(
      'Invalid wheel stop.',
    );
    expect(() => wheelSegments([{ ...disabled, weight: -1 }])).to.throw(
      'Invalid wheel items.',
    );
    expect(() => wheelSegments([disabled])).to.throw(
      'Invalid game return rate.',
    );
  });

  it('shows a bobbing one-o-clock song bubble only until the stop bubble appears', () => {
    const value = result('wheel');
    const gif = new GifReader(
      gameAnimationFrames(value)[0].files[0].attachment,
    );
    // Later frames only carry changed pixels, so composite like a GIF player.
    const pixelAt = (frame, x, y) => {
      const pixels = new Uint8Array(gif.width * gif.height * 4);
      for (let index = 0; index <= frame; index += 1)
        gif.decodeAndBlitFrameRGBA(index, pixels);
      return Array.from(
        pixels.slice((y * gif.width + x) * 4, (y * gif.width + x) * 4 + 3),
      );
    };
    expect(pixelAt(0, 250, 66)).to.deep.equal([255, 255, 255]);
    expect(pixelAt(3, 250, 66)).to.deep.equal([255, 255, 255]);
    expect(pixelAt(0, 290, 36)).not.to.deep.equal(pixelAt(3, 290, 36));
    const frames = wheelFrames(value.display.items, { start: 0, winner: 1 });
    frames.forEach((frame) =>
      expect(frame.songPose !== undefined).to.equal(frame.stopScale === 0),
    );
  });

  it('interleaves blank slices with rewards while preserving odds and targeting each blank slice', () => {
    for (const prizeCount of [1, 2, 3, 8, 24]) {
      const items = [
        { multiplierMilli: 0, weight: 900 },
        ...Array.from({ length: prizeCount }, (_, index) => ({
          multiplierMilli: 1000 * (index + 1),
          weight: 100,
        })),
      ];
      const segments = wheelSegments(items);
      const blanks = segments.filter(({ itemIndex }) => itemIndex === 0);
      expect(blanks.length).to.be.at.least(3);
      expect(segments.at(-1).end - segments[0].start).to.be.closeTo(
        Math.PI * 2,
        1e-12,
      );
      items.forEach((item, index) => {
        const area = segments
          .filter(({ itemIndex }) => itemIndex === index)
          .reduce((sum, segment) => sum + segment.end - segment.start, 0);
        expect(area / (Math.PI * 2)).to.be.closeTo(
          item.weight / (900 + prizeCount * 100),
          1e-12,
        );
      });
      blanks.forEach((blank, slice) => {
        const next = segments[segments.indexOf(blank) + 1];
        expect(next.itemIndex).not.to.equal(0);
        const frames = wheelFrames(items, { start: 1, winner: 0, slice });
        expect(frames.at(-1).winnerSlice).to.equal(segments.indexOf(blank));
        expect(wheelStopAngle(items, frames)).to.equal(0);
      });
    }
    expect(wheelSegments([{ multiplierMilli: 0, weight: 1 }])).to.have.length(
      1,
    );
  });

  it('keeps the settled wheel image identical to the last GIF frame', function () {
    this.timeout(10000);
    const value = result('wheel');
    value.wheelVisualSeed = 221645057243911;
    const gif = new GifReader(
      gameAnimationFrames(value)[0].files[0].attachment,
    );
    const last = new Uint8Array(gif.width * gif.height * 4);
    for (let index = 0; index < gif.numFrames(); index += 1)
      gif.decodeAndBlitFrameRGBA(index, last);
    const settled = PNG.sync.read(
      gameReply({ ...value, id: 123 }).files[0].attachment,
    );
    let bubbleWhite = 0;
    let bubbleBlack = 0;
    for (let y = 340; y < 428; y += 1)
      for (let x = 280; x < 428; x += 1) {
        const offset = (y * settled.width + x) * 4;
        const color = settled.data.subarray(offset, offset + 3);
        if (color.every((channel) => channel > 245)) bubbleWhite += 1;
        if (color.every((channel) => channel < 30)) bubbleBlack += 1;
      }
    expect(bubbleWhite).to.be.greaterThan(1000);
    expect(bubbleBlack).to.be.greaterThan(300);
    expect([settled.width, settled.height]).to.deep.equal([
      gif.width,
      gif.height,
    ]);
    const pixel = (x, y) =>
      Array.from(
        settled.data.subarray(
          (y * settled.width + x) * 4,
          (y * settled.width + x) * 4 + 3,
        ),
      );
    const background = pixel(0, 0);
    const middle = Math.floor(settled.height / 2);
    const covered = Array.from({ length: settled.width }, (_, x) => x).filter(
      (x) => pixel(x, middle).some((c, i) => c !== background[i]),
    );
    expect(covered.at(-1) - covered[0] + 1).to.be.at.least(settled.width * 0.8);
    for (const [x, y] of [
      [settled.width - 6, settled.height - 6],
      [settled.width - 6, 5],
    ])
      expect(pixel(x, y)).to.deep.equal(background);
    let difference = 0;
    for (let index = 0; index < last.length; index += 4)
      for (let channel = 0; channel < 3; channel += 1)
        difference += Math.abs(
          last[index + channel] - settled.data[index + channel],
        );
    // The GIF palette is quantized; only small per-pixel error is expected.
    expect(difference / (last.length * 0.75)).to.be.lessThan(4);
  });

  it('retains deterministic historical wheel replay and rejects malformed new animation metadata', function () {
    this.timeout(10000);
    const value = result('wheel');
    const legacy = ['blank', 'one', 'two', 'eight', 'blank', 'one'];
    expect(validateWheelAnimationFrames(legacy, value.display.items)).to.equal(
      legacy,
    );
    const legacyReply = { ...value, wheelFrames: legacy };
    const legacySnapshot = structuredClone(legacyReply);
    expect(gameAnimationFrames(legacyReply)).to.have.length(1);
    expect(legacyReply).to.deep.equal(legacySnapshot);
    delete value.wheelFrames;
    const frames = gameAnimationFrames(value);
    expect(gameAnimationFrames(value)[0].files[0].attachment).to.deep.equal(
      frames[0].files[0].attachment,
    );
    expect(() =>
      gameAnimationFrames({ ...value, wheelFrames: ['unknown'] }),
    ).to.throw('Invalid settled wheel animation.');
    expect(
      gameReply({ ...value, wheelFrames: ['unknown'] }).embeds[0].description,
    ).to.include('\n# 🔥 추가 보상 🔥\n');
  });
});
