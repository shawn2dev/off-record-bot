import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sharp from 'sharp';
import { XpProfile } from '../src/xp-profile.js';
import { rpsSvg } from '../src/xp-rps-image.js';

describe('Bounded comic RPS WebP rendering', () => {
  let images;
  const revealing = {
    state: 'revealing',
    roundIndex: 1,
    drawCount: 0,
    hand: 'rock',
    opponentHand: 'scissors',
    amountXp: 1000,
    stakeXp: 940,
    feeXp: 60,
    winMultiplierMilli: 2000,
  };
  const completed = {
    ...revealing,
    state: 'completed',
    result: { type: 'win', payoutXp: 1880, netXp: 880 },
  };
  beforeEach(() => {
    images = new XpProfile({ store: null, discord: null });
  });
  afterEach(async () => {
    await images.close();
  });

  it('encodes exactly three once-only frames at the required dimensions and durations, then releases the child', async () => {
    const pending = images.renderAnimation(
      [
        rpsSvg(revealing, { stage: 'chant' }),
        rpsSvg(revealing, { stage: 'hand' }),
        rpsSvg(completed),
      ],
      [700, 1500, 2200],
    );
    const worker = images.worker;
    const bytes = await pending;
    const metadata = await sharp(bytes, { animated: true }).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.width, 1200);
    assert.equal(metadata.pageHeight, 700);
    assert.equal(metadata.pages, 3);
    assert.equal(metadata.loop, 1);
    assert.deepEqual(metadata.delay, [700, 1500, 2200]);
    assert.ok(bytes.length < 256 * 1024, `${bytes.length} bytes`);
    assert.equal(images.worker, null);
    assert.ok(worker.exitCode !== null || worker.signalCode !== null);
  });

  it('preserves ordinary PNG rendering after a static WebP and rejects mismatched frame dimensions', async () => {
    await assert.rejects(
      images.renderAnimation(
        [
          rpsSvg(completed),
          '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        ],
        [700, 1500],
      ),
      /dimensions differ/,
    );
    const bytes = await images.render(
      rpsSvg({ ...revealing, state: 'choosing', hand: null }),
      { format: 'webp' },
    );
    assert.equal((await sharp(bytes).metadata()).format, 'webp');
    assert.equal(images.worker, null);
    const png = await images.render(
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#71e2dd"/></svg>',
    );
    const metadata = await sharp(png).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 20);
    assert.equal(metadata.height, 20);
  });
});
