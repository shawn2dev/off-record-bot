import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sharp from 'sharp';
import { XpProfile } from '../src/xp-profile.js';
import { rpsSvg } from '../src/xp-rps-image.js';

describe('Bounded comic RPS WebP rendering', () => {
  let images;
  const fragment = (content) =>
    new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="700" font-family="Noto Sans KR">${content}</svg>`,
      {
        font: {
          fontFiles: [
            fileURLToPath(
              new URL('../assets/profile/NotoSansKR.ttf', import.meta.url),
            ),
          ],
          loadSystemFonts: false,
          defaultFontFamily: 'Noto Sans KR',
        },
      },
    );
  const textNode = (svg, value) => {
    const node = svg
      .match(/<text\b[^>]*>[^<]*<\/text>/g)
      .find((item) => item.endsWith(`>${value}</text>`));
    assert.ok(node, `Missing text: ${value}`);
    return node;
  };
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

  it('centers the five-degree VS on the divider at its actual visual midpoint', () => {
    const node = textNode(rpsSvg(completed), 'VS');
    assert.match(node, /transform="rotate\(-5 /);
    const bounds = fragment(node).getBBox();
    assert.ok(bounds);
    const centerY = bounds.y + bounds.height / 2;
    const dividerX = 641 + ((centerY - 196) * (535 - 641)) / (432 - 196);
    assert.ok(Math.abs(bounds.x + bounds.width / 2 - dividerX) < 2);
  });

  it('keeps win/loss headings on the challenger side without touching the title, avatar or crown', () => {
    for (const [type, heading] of [
      ['win', '내가 이겼다!'],
      ['lose', '졌다...'],
    ]) {
      const svg = rpsSvg({
        ...completed,
        result: { type, payoutXp: type === 'win' ? 1880 : 0, netXp: 0 },
      });
      const node = textNode(svg, heading);
      const bounds = fragment(node).getBBox();
      assert.ok(bounds);
      const bottom = bounds.y + bounds.height;
      const dividerX = 695 + ((bottom + 20) * (604 - 695)) / (152 + 20);
      assert.ok(bounds.x + bounds.width < dividerX - 8, heading);
      const defs = svg.match(/<defs>[\s\S]*?<\/defs>/)?.[0];
      const challenger = svg.match(
        /<g data-challenger-x="[^"]+"[\s\S]*?<\/g><\/g>/,
      )?.[0];
      const crown = svg.match(/<path d="m[^"]+"[^>]*\/>/)?.[0];
      assert.ok(defs && challenger && crown);
      const foreground = fragment(node).render().pixels;
      const obstacles = fragment(
        `${defs}${challenger}${crown}${textNode(svg, '가위바위보')}`,
      ).render().pixels;
      let overlaps = 0;
      for (let index = 3; index < foreground.length; index += 4)
        if (foreground[index] > 16 && obstacles[index] > 16) overlaps++;
      assert.equal(overlaps, 0, heading);
    }
  });

  it('keeps shared hand and draw prompts between the players', () => {
    for (const [match, options, heading] of [
      [revealing, { stage: 'hand' }, '바위 대 가위!'],
      [{ ...revealing, state: 'draw', drawCount: 1 }, {}, '또 똑같잖아?!'],
    ]) {
      const bounds = fragment(
        textNode(rpsSvg(match, options), heading),
      ).getBBox();
      assert.ok(bounds);
      assert.ok(bounds.x + bounds.width / 2 > 600);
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
