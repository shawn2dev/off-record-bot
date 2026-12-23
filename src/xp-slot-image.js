import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';
import gifenc from 'gifenc';
import encodedArtwork from './xp-slot-art.js';
import encodedTableFont from './xp-slot-table-art.js';
import { GAME_ANIMATION_INTERVAL_MS } from './xp-games.js';
import { imageStepsSync } from './xp-image-steps.js';

const { GIFEncoder, applyPalette, quantize } = gifenc;
const artwork = Object.fromEntries(
  Object.entries(encodedArtwork).map(([id, encoded]) => [
    id,
    PNG.sync.read(Buffer.from(encoded, 'base64')),
  ]),
);
const colors = {
  waiting: [73, 78, 87],
  matched: [44, 159, 90],
  missed: [201, 75, 84],
};
const padding = 8;
const gap = 8;
const cellWidth = 64;
const cellHeight = 64;
const radius = 12;
const emojiSize = 48;

function slotPixels(
  reels,
  {
    spinning = false,
    won = false,
    motionBlur = 0,
    moving = [true, true, true],
  } = {},
) {
  if (
    !Array.isArray(reels) ||
    reels.length !== 3 ||
    reels.some((id) => !Object.hasOwn(artwork, id))
  )
    throw new Error('Unknown settled slot symbols.');
  if (
    !Number.isSafeInteger(motionBlur) ||
    motionBlur < 0 ||
    motionBlur > 12 ||
    (!spinning && motionBlur !== 0) ||
    !Array.isArray(moving) ||
    moving.length !== 3 ||
    moving.some((value) => typeof value !== 'boolean')
  )
    throw new Error('Invalid slot motion blur.');
  const image = new PNG({
    width: padding * 2 + cellWidth * 3 + gap * 2,
    height: padding * 2 + cellHeight,
  });
  reels.forEach((id, index) => {
    const matched = won && reels.filter((symbol) => symbol === id).length > 1;
    const color = colors[spinning ? 'waiting' : matched ? 'matched' : 'missed'];
    const left = padding + index * (cellWidth + gap);
    for (let y = 0; y < cellHeight; y += 1) {
      for (let x = 0; x < cellWidth; x += 1) {
        const dx = Math.max(radius - x - 0.5, x + 0.5 - cellWidth + radius, 0);
        const dy = Math.max(radius - y - 0.5, y + 0.5 - cellHeight + radius, 0);
        const alpha = Math.max(
          0,
          Math.min(1, radius + 0.5 - Math.hypot(dx, dy)),
        );
        const offset = ((y + padding) * image.width + left + x) * 4;
        color.forEach((channel, channelIndex) => {
          image.data[offset + channelIndex] = channel;
        });
        image.data[offset + 3] = Math.round(alpha * 255);
      }
    }
    const emoji = artwork[id];
    const distance = moving[index] ? motionBlur : 0;
    const margin = (cellHeight - emojiSize) / 2;
    for (
      let y = Math.max(-distance, -margin);
      y < Math.min(emojiSize + distance, emojiSize + margin);
      y += 1
    ) {
      for (let x = 0; x < emojiSize; x += 1) {
        const target =
          ((padding + margin + y) * image.width +
            left +
            (cellWidth - emojiSize) / 2 +
            x) *
          4;
        if (image.data[target + 3] === 0) continue;
        const sums = [0, 0, 0];
        let alphaSum = 0;
        // Average only the glyph vertically; leave cell colors and bounds intact.
        for (let offset = -distance; offset <= distance; offset += 1) {
          const row = y + offset;
          if (row < 0 || row >= emojiSize) continue;
          const source =
            (Math.floor((row * emoji.height) / emojiSize) * emoji.width +
              Math.floor((x * emoji.width) / emojiSize)) *
            4;
          const alpha = emoji.data[source + 3] / 255;
          alphaSum += alpha;
          for (let channel = 0; channel < 3; channel += 1)
            sums[channel] += emoji.data[source + channel] * alpha;
        }
        const samples = distance * 2 + 1;
        const alpha = alphaSum / samples;
        for (let channel = 0; channel < 3; channel += 1)
          image.data[target + channel] = Math.round(
            sums[channel] / samples +
              image.data[target + channel] * (1 - alpha),
          );
      }
    }
  });
  return image;
}

export function slotImage(reels, options) {
  return PNG.sync.write(slotPixels(reels, options));
}

export function slotAnimationImage(frames) {
  return imageStepsSync(slotAnimationImageSteps(frames));
}

export function* slotAnimationImageSteps(frames) {
  if (!Array.isArray(frames) || frames.length < 2)
    throw new Error('Slot animation requires spinning and settled frames.');
  const motionDelay = 150;
  const images = [];
  for (const { reels, ...options } of frames) {
    for (const motionBlur of options.spinning ? [0, 6, 12] : [0]) {
      images.push({
        image: slotPixels(reels, { ...options, motionBlur }),
        delay: !options.spinning
          ? 0
          : motionBlur
            ? motionDelay
            : GAME_ANIMATION_INTERVAL_MS - motionDelay * 2,
      });
      yield;
    }
  }
  const palette = [
    ...Object.values(colors),
    ...quantize(Buffer.concat(images.map(({ image }) => image.data)), 252),
  ];
  yield;
  const gif = GIFEncoder();
  for (const { image, delay } of images) {
    const indices = applyPalette(image.data, palette);
    for (let index = 0; index < indices.length; index += 1)
      indices[index] = image.data[index * 4 + 3] < 128 ? 0 : indices[index] + 1;
    gif.writeFrame(indices, image.width, image.height, {
      palette: [[0, 0, 0], ...palette],
      transparent: true,
      transparentIndex: 0,
      delay,
      repeat: -1,
      dispose: 1,
    });
    yield;
  }
  gif.finish();
  return Buffer.from(gif.bytes());
}

let tableFont;

export function slotOddsImage(headers, rows) {
  if (
    !Array.isArray(headers) ||
    headers.length !== 4 ||
    !headers.every((value) => typeof value === 'string') ||
    !Array.isArray(rows) ||
    rows.length !== 3 ||
    rows.some(
      (row) =>
        !Object.hasOwn(artwork, row.symbol) ||
        !Array.isArray(row.cells) ||
        row.cells.length !== 4 ||
        !row.cells.every((value) => typeof value === 'string'),
    )
  )
    throw new Error('Invalid slot probability table.');
  tableFont ??= PNG.sync.read(Buffer.from(encodedTableFont.image, 'base64'));
  const columns = [120, 200, 280, 280];
  const rowHeight = 64;
  const image = new PNG({ width: 880, height: rowHeight * 4 });
  const background = [26, 27, 29];
  const border = [57, 58, 60];
  for (let offset = 0; offset < image.data.length; offset += 4) {
    image.data.set(background, offset);
    image.data[offset + 3] = 255;
  }
  const pixel = (x, y, color) =>
    image.data.set([...color, 255], (y * image.width + x) * 4);
  for (let y = 0; y < image.height; y += 1) {
    for (const x of [0, 1, 119, 120, 319, 320, 599, 600, 878, 879])
      pixel(x, y, border);
  }
  for (const y of [0, 1, 63, 64, 127, 128, 191, 192, 254, 255]) {
    for (let x = 0; x < image.width; x += 1) pixel(x, y, border);
  }
  const copy = (
    source,
    left,
    top,
    width,
    height,
    sourceLeft = 0,
    sourceWidth = source.width,
  ) => {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const input =
          (Math.floor((y * source.height) / height) * source.width +
            sourceLeft +
            Math.floor((x * sourceWidth) / width)) *
          4;
        const output = ((top + y) * image.width + left + x) * 4;
        const alpha = source.data[input + 3] / 255;
        for (let channel = 0; channel < 3; channel += 1)
          image.data[output + channel] = Math.round(
            source.data[input + channel] * alpha +
              image.data[output + channel] * (1 - alpha),
          );
      }
    }
  };
  const textWidth = (value) =>
    Array.from(value).reduce((sum, char) => {
      const glyph = encodedTableFont.glyphs[char];
      if (!glyph) throw new Error('Unsupported slot table character.');
      return sum + glyph.advance;
    }, 0);
  const text = (value, left, top) => {
    for (const char of value) {
      const glyph = encodedTableFont.glyphs[char];
      copy(
        tableFont,
        left,
        top,
        glyph.width,
        tableFont.height,
        glyph.x,
        glyph.width,
      );
      left += glyph.advance;
    }
  };
  let left = 0;
  headers.forEach((header, column) => {
    const width = textWidth(header);
    if (width > columns[column] - 16)
      throw new Error('Slot table heading exceeds its column.');
    text(header, left + Math.floor((columns[column] - width) / 2), 12);
    left += columns[column];
  });
  rows.forEach((row, index) => {
    const top = (index + 1) * rowHeight;
    copy(artwork[row.symbol], 12, top + 16, 32, 32);
    let left = 0;
    row.cells.forEach((value, column) => {
      const width = textWidth(value);
      if (width > columns[column] - (column === 0 ? 62 : 32))
        throw new Error('Slot table value exceeds its column.');
      text(
        value,
        column === 0 ? 54 : left + columns[column] - 16 - width,
        top + 12,
      );
      left += columns[column];
    });
  });
  return PNG.sync.write(image);
}
