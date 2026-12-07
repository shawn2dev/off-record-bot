import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'mocha';
import omggif from 'omggif';
import { PNG } from 'pngjs';
import {
  diceAnimationGif,
  diceResultImage,
  DICE_ANIMATION_MS,
} from '../src/xp-dice-image.js';

const faceMasks = [
  '000010000',
  '100000001',
  '100010001',
  '101000101',
  '101010101',
  '101101101',
];
const pipCenters = [
  [-24, -24],
  [0, -24],
  [24, -24],
  [-24, 0],
  [0, 0],
  [24, 0],
  [-24, 24],
  [0, 24],
  [24, 24],
];
function decodedFrame(reader, frame) {
  const pixels = Buffer.alloc(reader.width * reader.height * 4);
  reader.decodeAndBlitFrameRGBA(frame, pixels);
  return pixels;
}
function faceMask(pixels, die) {
  const color = die ? 36 : 118;
  return pipCenters
    .map(([x, y]) =>
      pixels[((80 + y) * 320 + 90 + die * 140 + x) * 4] === color ? '1' : '0',
    )
    .join('');
}

function resultFaceMask(pixels, die) {
  return pipCenters
    .map(([x, y]) =>
      pixels[
        ((42 + Math.round(y * 0.576)) * 256 +
          34 +
          die * 128 +
          Math.round(x * 0.576)) *
          4
      ] === (die ? 36 : 118)
        ? '1'
        : '0',
    )
    .join('');
}

function resultDigitMask(pixels, die) {
  return [
    [0, -22],
    [15, -10],
    [15, 10],
    [0, 22],
    [-15, 10],
    [-15, -10],
    [0, 0],
  ]
    .map(([x, y]) =>
      pixels[
        ((42 + Math.round(y * 0.8)) * 256 +
          90 +
          die * 128 +
          Math.round(x * 0.8)) *
          4
      ] === 235
        ? '1'
        : '0',
    )
    .join('');
}

function inkHeight(image, left, right, color) {
  const rows = [];
  for (let y = 0; y < image.height; y += 1)
    for (let x = left; x < right; x += 1)
      if (image.data[(y * image.width + x) * 4] === color) rows.push(y);
  assert.ok(rows.length);
  return Math.max(...rows) - Math.min(...rows) + 1;
}

describe('Result-linked dice pip animation', () => {
  it('changes pips at about 0.85x speed, progressively slows down and holds committed rolls without looping', () => {
    const image = diceAnimationGif(2, 5);
    const reader = new omggif.GifReader(image);
    assert.equal(image.subarray(0, 6).toString(), 'GIF89a');
    assert.equal(reader.width, 320);
    assert.equal(reader.height, 160);
    assert.equal(reader.numFrames(), 14);
    const delays = Array.from(
      { length: reader.numFrames() },
      (_, frame) => reader.frameInfo(frame).delay * 10,
    );
    const duration = delays.reduce((sum, delay) => sum + delay, 0);
    assert.equal(duration, DICE_ANIMATION_MS);
    assert.equal(duration, 2940);
    assert.ok(Math.abs(2500 / duration - 0.85) < 0.001);
    assert.equal(delays[0], 120);
    assert.ok(Math.abs(100 / delays[0] - 0.85) < 0.02);
    for (let frame = 1; frame < delays.length; frame += 1)
      assert.ok(
        delays[frame] >= delays[frame - 1],
        'Transitions must only get slower.',
      );
    assert.ok(delays.at(-2) > delays[0] * 2);
    assert.equal(delays.at(-1), 590);
    assert.equal(reader.loopCount(), null);
    const first = decodedFrame(reader, 0);
    const next = decodedFrame(reader, 1);
    assert.notDeepEqual(first, next);
    for (const die of [0, 1]) {
      assert.notEqual(faceMask(first, die), faceMask(next, die));
      assert.equal(
        new Set(
          Array.from({ length: 6 }, (_, frame) =>
            faceMask(decodedFrame(reader, frame), die),
          ),
        ).size,
        6,
      );
    }
    for (let frame = 1; frame < delays.length - 1; frame += 1)
      for (const die of [0, 1])
        assert.notEqual(
          faceMask(decodedFrame(reader, frame - 1), die),
          faceMask(decodedFrame(reader, frame), die),
        );
    const final = decodedFrame(reader, reader.numFrames() - 1);
    for (const [die, roll] of [2, 5].entries())
      assert.equal(faceMask(final, die), faceMasks[roll - 1]);
    for (const [x, y] of [
      [90, 35],
      [45, 80],
      [230, 35],
      [275, 80],
    ]) {
      const offset = (y * 320 + x) * 4;
      assert.deepEqual(
        first.subarray(offset, offset + 4),
        next.subarray(offset, offset + 4),
      );
      assert.equal(
        first[offset],
        235,
        'Square boxes must remain fixed and clearly visible.',
      );
    }
    assert.equal(diceAnimationGif(2, 5), image);
    assert.notDeepEqual(diceAnimationGif(5, 2), image);
  });

  it('ends on the exact left/right values for all 36 outcomes, including every tie', () => {
    for (let creator = 1; creator <= 6; creator += 1)
      for (let opponent = 1; opponent <= 6; opponent += 1) {
        const reader = new omggif.GifReader(
          diceAnimationGif(creator, opponent),
        );
        const final = decodedFrame(reader, reader.numFrames() - 1);
        assert.equal(
          faceMask(final, 0),
          faceMasks[creator - 1],
          `Left result: ${creator}:${opponent}`,
        );
        assert.equal(
          faceMask(final, 1),
          faceMasks[opponent - 1],
          `Right result: ${creator}:${opponent}`,
        );
        const result = PNG.sync.read(diceResultImage(creator, opponent));
        assert.equal(result.width, 256);
        assert.equal(result.height, 83);
        assert.equal(resultFaceMask(result.data, 0), faceMasks[creator - 1]);
        assert.equal(resultFaceMask(result.data, 1), faceMasks[opponent - 1]);
        const digitMasks = [
          '0110000',
          '1101101',
          '1111001',
          '0110011',
          '1011011',
          '1011111',
        ];
        assert.equal(resultDigitMask(result.data, 0), digitMasks[creator - 1]);
        assert.equal(resultDigitMask(result.data, 1), digitMasks[opponent - 1]);
      }
  });

  it('renders dice faces and high-contrast numbers at about 80% of the previous result size for every face', () => {
    for (let value = 1; value <= 6; value += 1) {
      const encoded = diceResultImage(value, value);
      const image = PNG.sync.read(encoded);
      for (let die = 0; die < 2; die += 1) {
        const color = die ? 36 : 118;
        const iconHeight = inkHeight(image, die * 128, 68 + die * 128, color);
        assert.ok(Math.abs(iconHeight / 73 - 0.8) < 0.025);
        assert.equal(
          inkHeight(image, 72 + die * 128, 116 + die * 128, 235),
          38,
        );
      }
      assert.equal(diceResultImage(value, value), encoded);
    }
    assert.notDeepEqual(diceResultImage(2, 6), diceResultImage(6, 2));
  });

  it('rejects missing, fractional and out-of-range results rather than substituting unrelated rolls', () => {
    for (const invalid of [
      undefined,
      null,
      0,
      7,
      -1,
      1.5,
      '2',
      true,
      NaN,
      Infinity,
    ]) {
      assert.throws(() => diceAnimationGif(invalid, 1), RangeError);
      assert.throws(() => diceAnimationGif(1, invalid), RangeError);
      assert.throws(() => diceResultImage(invalid, 1), RangeError);
      assert.throws(() => diceResultImage(1, invalid), RangeError);
    }
  });
});
