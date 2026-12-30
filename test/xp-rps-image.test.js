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

  it('labels the initial contest, repeated doubles and upfront match fee', () => {
    assert.ok(rpsSvg(completed).includes('>대전료 선차감 '));
    for (const [roundIndex, label] of [
      [1, '승부'],
      [2, '묻고 더블'],
      [3, '묻고 더블 2차'],
      [4, '묻고 더블 3차'],
      [12, '묻고 더블 11차'],
    ]) {
      const svg = rpsSvg({ ...completed, roundIndex });
      assert.ok(svg.includes(`>${label}</text>`), label);
      assert.ok(!svg.includes('라운드'));
    }
  });

  it('encodes a static last frame alongside the animation and releases the shared worker', async () => {
    const finalSvg = rpsSvg({ ...completed, roundIndex: 3 });
    const pending = images.renderAnimationWithStill(
      [
        rpsSvg(revealing, { stage: 'chant' }),
        rpsSvg(revealing, { stage: 'hand' }),
        finalSvg,
      ],
      [700, 1500, 2200],
    );
    const worker = images.worker;
    const { animation, still } = await pending;
    assert.equal(images.worker, null);
    assert.ok(worker.exitCode !== null || worker.signalCode !== null);
    const animated = await sharp(animation, { animated: true }).metadata();
    assert.equal(animated.pages, 3);
    assert.deepEqual(animated.delay, [700, 1500, 2200]);
    const metadata = await sharp(still, { animated: true }).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.width, 720);
    assert.equal(metadata.height, 420);
    assert.equal(metadata.pages ?? 1, 1);
    assert.ok(still.length < 128 * 1024, `${still.length} bytes`);
    const expected = await images.render(finalSvg, { format: 'webp' });
    assert.deepEqual(still, expected);
    const png = await images.render(
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>',
    );
    assert.equal((await sharp(png).metadata()).format, 'png');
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
    assert.equal(metadata.width, 720);
    assert.equal(metadata.pageHeight, 420);
    assert.equal(metadata.pages, 3);
    assert.equal(metadata.loop, 1);
    assert.deepEqual(metadata.delay, [700, 1500, 2200]);
    assert.ok(bytes.length < 256 * 1024, `${bytes.length} bytes`);
    assert.equal(images.worker, null);
    assert.ok(worker.exitCode !== null || worker.signalCode !== null);
  });

  it('preserves ordinary PNG rendering after a static WebP and rejects mismatched frame dimensions', async () => {
    await assert.rejects(
      images.render(rpsSvg(completed), {
        format: 'webp',
        frames: null,
        includeStill: true,
      }),
      /Invalid image sequence/,
    );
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
