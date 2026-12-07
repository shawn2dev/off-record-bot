import gifenc from 'gifenc';
import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';

const frameDelays = [
  120, 120, 120, 130, 140, 150, 160, 170, 190, 210, 240, 280, 320, 590,
];
export const DICE_ANIMATION_MS = frameDelays.reduce(
  (sum, delay) => sum + delay,
  0,
);
const width = 320;
const height = 160;
const palette = [
  [24, 28, 40],
  [14, 17, 26],
  [235, 239, 247],
  [184, 194, 212],
  [118, 84, 217],
  [36, 128, 90],
];
const faces = [
  [[0, 0]],
  [
    [-24, -24],
    [24, 24],
  ],
  [
    [-24, -24],
    [0, 0],
    [24, 24],
  ],
  [
    [-24, -24],
    [24, -24],
    [-24, 24],
    [24, 24],
  ],
  [
    [-24, -24],
    [24, -24],
    [0, 0],
    [-24, 24],
    [24, 24],
  ],
  [
    [-24, -24],
    [24, -24],
    [-24, 0],
    [24, 0],
    [-24, 24],
    [24, 24],
  ],
];
const cached = new Map();
const resultCache = new Map();
const digits = [
  [],
  [1, 2],
  [0, 1, 3, 4, 6],
  [0, 1, 2, 3, 6],
  [1, 2, 5, 6],
  [0, 2, 3, 5, 6],
  [0, 2, 3, 4, 5, 6],
];
const segments = [
  [-13, -24, 26, 5],
  [13, -24, 5, 22],
  [13, 2, 5, 22],
  [-13, 19, 26, 5],
  [-18, 2, 5, 22],
  [-18, -24, 5, 22],
  [-13, -2, 26, 4],
];
const edgeDistance = (a, b) =>
  Math.hypot(Math.max(Math.abs(a) - 42, 0), Math.max(Math.abs(b) - 42, 0));

function drawFace(
  pixels,
  centerX,
  centerY,
  value,
  color,
  imageWidth,
  scale = 1,
) {
  const radius = Math.round(7 * scale);
  for (const [left, top] of faces[value - 1]) {
    for (let dy = -radius; dy <= radius; dy += 1)
      for (let dx = -radius; dx <= radius; dx += 1)
        if (dx * dx + dy * dy <= radius * radius)
          pixels[
            (centerY + Math.round(top * scale) + dy) * imageWidth +
              centerX +
              Math.round(left * scale) +
              dx
          ] = color;
  }
}

function drawCard(
  pixels,
  centerX,
  centerY,
  color,
  imageWidth,
  imageHeight,
  scale = 1,
) {
  for (let y = 0; y < imageHeight; y += 1)
    for (let x = 0; x < imageWidth; x += 1) {
      const dx = (x - centerX) / scale;
      const dy = (y - centerY) / scale;
      const offset = y * imageWidth + x;
      if (edgeDistance(dx - 5, dy - 7) <= 8) pixels[offset] = 1;
      if (edgeDistance(dx, dy) <= 8)
        pixels[offset] = edgeDistance(dx, dy) > 6 ? color : 2;
    }
}

function checkedRolls(creatorRoll, opponentRoll) {
  const rolls = [creatorRoll, opponentRoll];
  if (rolls.some((roll) => !Number.isInteger(roll) || roll < 1 || roll > 6))
    throw new RangeError(
      'Dice images require two committed rolls from 1 to 6.',
    );
  return rolls;
}

export function diceResultImage(creatorRoll, opponentRoll) {
  const rolls = checkedRolls(creatorRoll, opponentRoll);
  const key = `${creatorRoll}:${opponentRoll}`;
  if (resultCache.has(key)) return resultCache.get(key);
  const scale = 0.8;
  const image = new PNG({
    width: Math.round(320 * scale),
    height: Math.round(104 * scale),
  });
  const pixels = new Uint8Array(image.width * image.height);
  const centerY = Math.round(52 * scale);
  for (let die = 0; die < 2; die += 1) {
    const centerX = Math.round((42 + die * 160) * scale);
    const digitX = Math.round((112 + die * 160) * scale);
    const color = 4 + die;
    drawCard(
      pixels,
      centerX,
      centerY,
      color,
      image.width,
      image.height,
      0.72 * scale,
    );
    drawFace(
      pixels,
      centerX,
      centerY,
      rolls[die],
      color,
      image.width,
      0.72 * scale,
    );
    for (const segment of digits[rolls[die]]) {
      const [left, top, segmentWidth, segmentHeight] = segments[segment];
      const leftX = digitX + Math.round(left * scale);
      const rightX = digitX + Math.round((left + segmentWidth) * scale);
      const bottomY = centerY + Math.round((top + segmentHeight) * scale);
      for (let y = centerY + Math.round(top * scale); y < bottomY; y += 1) {
        pixels.fill(2, y * image.width + leftX, y * image.width + rightX);
      }
    }
  }
  for (let pixel = 0; pixel < pixels.length; pixel += 1) {
    const [red, green, blue] = palette[pixels[pixel]];
    image.data[pixel * 4] = red;
    image.data[pixel * 4 + 1] = green;
    image.data[pixel * 4 + 2] = blue;
    image.data[pixel * 4 + 3] = 255;
  }
  const encoded = PNG.sync.write(image);
  resultCache.set(key, encoded);
  return encoded;
}

export function diceAnimationGif(creatorRoll, opponentRoll) {
  const rolls = checkedRolls(creatorRoll, opponentRoll);
  const key = `${creatorRoll}:${opponentRoll}`;
  if (cached.has(key)) return cached.get(key);
  const background = new Uint8Array(width * height);
  for (let die = 0; die < 2; die += 1)
    drawCard(background, 90 + die * 140, 80, 4 + die, width, height);
  const gif = gifenc.GIFEncoder();
  for (let frame = 0; frame < frameDelays.length; frame += 1) {
    const pixels = background.slice();
    const settled = frame === frameDelays.length - 1;
    for (let die = 0; die < 2; die += 1) {
      const value = settled
        ? rolls[die]
        : ((frame * (die ? 5 : 1) + die * 3) % 6) + 1;
      drawFace(pixels, 90 + die * 140, 80, value, 4 + die, width);
    }
    gif.writeFrame(pixels, width, height, {
      palette,
      delay: frameDelays[frame],
      repeat: -1,
      dispose: 1,
    });
  }
  gif.finish();
  const image = Buffer.from(gif.bytes());
  cached.set(key, image);
  return image;
}
