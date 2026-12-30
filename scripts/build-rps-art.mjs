import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { PNG } from 'pngjs';

const source = process.argv[2];
if (!source)
  throw new Error('Provide the original square nine-panel PNG path.');
const sheet = PNG.sync.read(readFileSync(source));
if (sheet.width !== sheet.height || sheet.width < 9)
  throw new Error('Expected a square nine-panel PNG.');
const directory = new URL('../assets/rps/', import.meta.url);
mkdirSync(directory, { recursive: true });
const holes = [
  [
    [50, 166],
    [284, 207],
    [38, 195],
  ],
  [
    [271, 268],
    [286, 226],
    [297, 170],
    [297, 126],
    [288, 104],
    [316, 106],
  ],
  [
    [269, 186],
    [97, 139],
    [295, 245],
    [266, 149],
    [61, 274],
  ],
  [
    [94, 153],
    [236, 157],
    [85, 196],
    [250, 193],
    [239, 100],
  ],
  [
    [103, 159],
    [246, 159],
    [98, 117],
    [89, 198],
    [256, 199],
  ],
  [
    [95, 156],
    [88, 115],
    [254, 196],
    [83, 195],
  ],
  [
    [90, 145],
    [238, 163],
    [76, 188],
    [249, 199],
    [246, 110],
  ],
  [
    [67, 146],
    [266, 210],
    [76, 229],
  ],
  [
    [78, 161],
    [261, 166],
    [90, 201],
  ],
];

function matte(tile, index) {
  const { width, height, data } = tile;
  const source = Buffer.from(data);
  const removed = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0,
    tail = 0;
  const enqueue = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = y * width + x;
    if (visited[offset]) return;
    visited[offset] = 1;
    const [red, green, blue, alpha] = source.subarray(
      offset * 4,
      offset * 4 + 4,
    );
    const low = Math.min(red, green, blue);
    const high = Math.max(red, green, blue);
    if (
      alpha < 8 ||
      (low >= 229 && high - low <= 22) ||
      (y > height * 0.81 && low >= 130 && high - low <= 40 && blue >= red - 3)
    ) {
      removed[offset] = 1;
      queue[tail++] = offset;
    }
  };
  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }
  for (const [x, y] of holes[index]) enqueue(x, y);
  const haloBottom = index < 3 ? 115 : index === 8 ? 70 : 80;
  for (let y = 0; y < Math.min(height, haloBottom); y++)
    for (let x = 0; x < width; x++) enqueue(x, y);
  while (head < tail) {
    const offset = queue[head++];
    const x = offset % width,
      y = Math.floor(offset / width);
    enqueue(x - 1, y);
    enqueue(x + 1, y);
    enqueue(x, y - 1);
    enqueue(x, y + 1);
  }
  for (let offset = 0; offset < removed.length; offset++) {
    if (removed[offset]) {
      data[offset * 4 + 3] = 0;
      continue;
    }
    const pixel = source.subarray(offset * 4, offset * 4 + 3);
    if (
      Math.min(...pixel) < 190 ||
      Math.max(...pixel) - Math.min(...pixel) > 32
    )
      continue;
    const x = offset % width,
      y = Math.floor(offset / width);
    let adjacent = false,
      reference = null;
    for (let ny = Math.max(0, y - 3); ny <= Math.min(height - 1, y + 3); ny++)
      for (
        let nx = Math.max(0, x - 3);
        nx <= Math.min(width - 1, x + 3);
        nx++
      ) {
        const neighbor = ny * width + nx;
        if (Math.abs(nx - x) <= 1 && Math.abs(ny - y) <= 1 && removed[neighbor])
          adjacent = true;
        const color = source.subarray(neighbor * 4, neighbor * 4 + 3);
        if (
          !removed[neighbor] &&
          Math.max(...color) < 170 &&
          (!reference ||
            color[0] + color[1] + color[2] <
              reference[0] + reference[1] + reference[2])
        )
          reference = color;
      }
    if (!adjacent || !reference) continue;
    const alpha = Math.max(
      ...Array.from(
        pixel,
        (value, channel) => (255 - value) / (255 - reference[channel]),
      ),
    );
    for (let channel = 0; channel < 3; channel++)
      data[offset * 4 + channel] =
        alpha > 0
          ? Math.max(
              0,
              Math.min(255, Math.round(255 - (255 - pixel[channel]) / alpha)),
            )
          : pixel[channel];
    data[offset * 4 + 3] = Math.round(alpha * 255);
  }
}
// Omit the reference sheet's panel dividers.
const cellSize = sheet.width / 3;
const inset = Math.max(1, Math.round(cellSize / 64));
for (let index = 0; index < 9; index += 1) {
  const column = index % 3;
  const row = Math.floor(index / 3);
  const x = Math.round(column * cellSize) + inset;
  const y = Math.round(row * cellSize) + inset;
  const width = Math.round((column + 1) * cellSize) - inset - x;
  const height = Math.round((row + 1) * cellSize) - inset - y;
  const tile = new PNG({ width, height });
  PNG.bitblt(sheet, tile, x, y, width, height, 0, 0);
  matte(tile, index);
  writeFileSync(new URL(`${index + 1}.png`, directory), PNG.sync.write(tile));
}
