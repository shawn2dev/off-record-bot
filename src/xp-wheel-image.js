import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';
import gifenc from 'gifenc';
import { decodeFont, painter } from './xp-attendance-image.js';
import encodedFont from './xp-wheel-font.js';
import { XP_KO } from './xp-locale-ko.js';
import { imageStepsSync } from './xp-image-steps.js';

const { GIFEncoder, nearestColorIndex, quantize } = gifenc;
const font = decodeFont(encodedFont);
const width = 432;
const height = 432;
// The board fills over 80% of the canvas; the arm and bubbles may cover it.
const scale = 178 / 134;
const cx = 216;
const cy = 216;
const outer = 178;
const inner = 160;
const hub = 26;
const fingerRadius = 114;
const TAU = Math.PI * 2;
const origin = -Math.PI / 6;
const background = [26, 29, 41];
const rim = [255, 196, 72];
const skin = [255, 216, 184];
const skinEdge = [196, 128, 100];
const ink = [44, 36, 62];
const bubbleInk = [24, 22, 28];
const bubbleTips = [
  [-62, -24],
  [-22, -34],
  [36, -29],
  [62, -10],
  [52, 8],
  [64, 31],
  [26, 24],
  [10, 34],
  [-26, 32],
  [-54, 25],
  [-65, 0],
];
const bubbleOutline = bubbleTips.flatMap(([ax, ay], index) => {
  const [bx, by] = bubbleTips[(index + 1) % bubbleTips.length];
  const controlX = (ax + bx) * 0.3;
  const controlY = (ay + by) * 0.3;
  return Array.from({ length: 6 }, (_, step) => {
    const t = step / 6;
    return [
      (1 - t) ** 2 * ax + 2 * (1 - t) * t * controlX + t ** 2 * bx,
      (1 - t) ** 2 * ay + 2 * (1 - t) * t * controlY + t ** 2 * by,
    ];
  });
});
const segmentColors = [
  [255, 120, 140],
  [255, 182, 72],
  [255, 222, 108],
  [110, 208, 150],
  [96, 178, 248],
  [160, 130, 250],
  [250, 146, 190],
];
// The finger sweeps at a constant speed, the stop bubble pops while it is
// still moving, then it coasts briefly before resting on the result.
const cruiseFrames = 25;
const frameDelays = [...Array(cruiseFrames).fill(80), 70, 60, 60, 70, 100];
const frameSteps = [0, ...Array(cruiseFrames).fill(1), 0.75, 0.45, 0.18, 0.05];
const stopFrame = cruiseFrames;
// 64 colours keep the flat artwork intact while shrinking the GIF.
const WHEEL_GIF_COLORS = 64;
export const WHEEL_ANIMATION_MS = frameDelays.reduce(
  (sum, delay) => sum + delay,
  0,
);

const clamp = (value) => Math.max(0, Math.min(1, value));
const modulo = (value, size) => ((value % size) + size) % size;
const mix = (a, b, t) => a.map((channel, i) => channel + (b[i] - channel) * t);

export function wheelLabel(multiplierMilli) {
  if (!Number.isSafeInteger(multiplierMilli) || multiplierMilli < 0)
    throw new Error('Invalid wheel multiplier.');
  return multiplierMilli === 0
    ? XP_KO.wheelBlankLabel
    : `×${String(multiplierMilli / 1000).replace(/(\.\d{2})\d+$/, '$1')}`;
}

export function wheelRotation(id) {
  if (!Number.isSafeInteger(id)) throw new Error('Invalid wheel rotation.');
  let hash = (id % 0x100000000) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b) >>> 0;
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return (hash / 0x100000000) * TAU;
}

export function wheelSegments(items, rotation = 0) {
  if (
    !Array.isArray(items) ||
    items.length < 1 ||
    items.length > 25 ||
    items.some((item) => !Number.isSafeInteger(item.weight) || item.weight < 0)
  )
    throw new Error('Invalid wheel items.');
  if (!Number.isFinite(rotation) || rotation < 0 || rotation >= TAU)
    throw new Error('Invalid wheel rotation.');
  const base = origin + rotation;
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (!Number.isSafeInteger(total) || total <= 0)
    throw new Error('Invalid game return rate.');
  const indexed = items.map((item, itemIndex) => ({
    ...item,
    itemIndex,
  }));
  const blanks = indexed.filter(
    (item) => item.weight > 0 && item.multiplierMilli === 0,
  );
  const prizes = indexed.filter(
    (item) => item.weight > 0 && item.multiplierMilli !== 0,
  );
  let layout = indexed;
  if (blanks.length > 0 && prizes.length > 0) {
    const groups = Math.max(3, Math.min(6, prizes.length));
    layout = Array.from({ length: groups }, (_, group) => {
      const rewards =
        prizes.length >= groups
          ? prizes.filter((_, index) => index % groups === group)
          : [
              {
                ...prizes[group % prizes.length],
                weight:
                  prizes[group % prizes.length].weight /
                  Math.ceil((groups - (group % prizes.length)) / prizes.length),
              },
            ];
      return [
        ...blanks.map((item) => ({ ...item, weight: item.weight / groups })),
        ...rewards,
      ];
    }).flat();
    layout.push(...indexed.filter((item) => item.weight === 0));
  }
  let cumulative = 0;
  return layout.map((item) => {
    const start = base + (cumulative / total) * TAU;
    cumulative += item.weight;
    const end = base + (cumulative / total) * TAU;
    return { start, end, center: (start + end) / 2, itemIndex: item.itemIndex };
  });
}

function segmentColor(items, index) {
  return items[index].multiplierMilli === 0
    ? [72, 78, 98]
    : segmentColors[index % segmentColors.length];
}

const discCache = new Map();

const angleFrom = (dx, dy, base) =>
  base + modulo(Math.atan2(dx, -dy) - base, TAU);

function* discImageSteps(items, segments) {
  const base = segments[0].start;
  const key = `${base}|${items
    .map(({ weight, multiplierMilli }) => `${weight}:${multiplierMilli}`)
    .join(',')}`;
  if (discCache.has(key)) return discCache.get(key);
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      image.data.set(background, offset);
      image.data[offset + 3] = 255;
    }
    if (y % 16 === 15) yield;
  }
  const visible = segments
    .map((segment, index) => ({ ...segment, index }))
    .filter(({ start, end }) => end > start);
  const labels = segments.map(({ start, end, itemIndex }) => {
    const span = end - start;
    if (span < 0.055) return null;
    const radial = span < 0.65;
    const chord = 2 * inner * 0.66 * Math.sin(Math.min(span, Math.PI) / 2);
    const size = radial ? Math.min(29, Math.floor(chord * 0.8)) : 37;
    const maxWidth = radial ? inner * 0.65 : Math.min(154, chord * 0.8);
    const label = new PNG({
      width: Math.ceil(maxWidth) + 4,
      height: size + 8,
    });
    painter(label, font).text(
      wheelLabel(items[itemIndex].multiplierMilli),
      label.width / 2,
      size * 0.86 + 4,
      size,
      [255, 255, 255],
      { align: 'center', maxWidth },
    );
    const center = (start + end) / 2;
    // Turn labels 180 degrees where they would otherwise read upside down.
    const flip = radial ? Math.sin(center) > 1e-9 : Math.cos(center) < -1e-9;
    return { image: label, radial, flip: flip ? -1 : 1 };
  });
  const sample = (dx, dy) => {
    const radius = Math.hypot(dx, dy);
    if (radius > outer) return background;
    if (radius > inner) return rim;
    const angle = angleFrom(dx, dy, base);
    const segment = visible.find(({ end }) => angle < end);
    const { start, end, center, index, itemIndex } = segment;
    if (
      visible.length > 1 &&
      Math.min(angle - start, end - angle) * radius < 0.7
    )
      return [255, 255, 255];
    let color = segmentColor(items, itemIndex);
    const label = labels[index];
    if (!label) return color;
    const u = dx * Math.cos(center) + dy * Math.sin(center);
    const v = dx * Math.sin(center) - dy * Math.cos(center);
    const { image: glyph, radial, flip } = label;
    const x = Math.floor(
      glyph.width / 2 + flip * (radial ? inner * 0.65 - v : u),
    );
    const y = Math.floor(
      glyph.height / 2 + flip * (radial ? -u : inner * 0.66 - v),
    );
    if (x >= 0 && y >= 0 && x < glyph.width && y < glyph.height) {
      const alpha = glyph.data[(y * glyph.width + x) * 4 + 3] / 255;
      color = mix(
        color,
        items[itemIndex].multiplierMilli === 0 ? [255, 255, 255] : ink,
        alpha,
      );
    }
    return color;
  };
  for (let y = cy - outer; y < cy + outer; y += 1) {
    for (let x = cx - outer; x < cx + outer; x += 1) {
      const sum = [0, 0, 0];
      for (const ox of [0.25, 0.75])
        for (const oy of [0.25, 0.75]) {
          const color = sample(x + ox - cx, y + oy - cy);
          for (let channel = 0; channel < 3; channel += 1)
            sum[channel] += color[channel] / 4;
        }
      for (let channel = 0; channel < 3; channel += 1)
        image.data[(y * width + x) * 4 + channel] = Math.round(sum[channel]);
    }
    if ((y - cy + outer) % 8 === 7) yield;
  }
  const { circle } = painter(image, font);
  for (let index = 0; index < 16; index += 1) {
    const angle = (index / 16) * TAU;
    circle(
      cx + Math.sin(angle) * (outer - 9),
      cy - Math.cos(angle) * (outer - 9),
      4.5,
      [255, 252, 228],
    );
  }
  circle(cx, cy, hub + 4, [255, 255, 255]);
  circle(cx, cy, hub - 4, rim);
  circle(cx, cy, 8, [255, 252, 228]);
  discCache.set(key, image);
  if (discCache.size > 8) discCache.delete(discCache.keys().next().value);
  return image;
}

function drawArm({ line: rawLine, circle: rawCircle }, angle) {
  const tip = [
    cx + Math.sin(angle) * fingerRadius,
    cy - Math.cos(angle) * fingerRadius,
  ];
  // The arm always points from eleven o'clock towards five o'clock.
  const dx = 0.5;
  const dy = Math.sqrt(3) / 2;
  const behind = (distance) => [
    tip[0] - dx * distance * scale,
    tip[1] - dy * distance * scale,
  ];
  const line = (x1, y1, x2, y2, thickness, color) =>
    rawLine(x1, y1, x2, y2, thickness * scale, color);
  const circle = (x, y, radius, color) =>
    rawCircle(x, y, radius * scale, color);
  const at = ([x, y], ox, oy) => [x + ox * scale, y + oy * scale];
  const palm = behind(43);
  const wrist = behind(69);
  const forearm = behind(96);
  const sleeve = behind(125);
  line(...wrist, ...sleeve, 35, skinEdge);
  line(...wrist, ...sleeve, 29, skin);
  line(...forearm, ...sleeve, 36, [68, 59, 112]);
  line(...forearm, ...sleeve, 30, [146, 124, 219]);
  line(...behind(91), ...behind(98), 35, [237, 231, 255]);
  circle(...palm, 23, skinEdge);
  line(...tip, ...behind(39), 18, skinEdge);
  circle(...palm, 20, skin);
  line(...tip, ...behind(39), 13, skin);
  line(...behind(3), ...behind(10), 8, [255, 240, 232]);
  line(...at(palm, 12, -4), ...at(palm, 21, 6), 13, skinEdge);
  line(...at(palm, 12, -4), ...at(palm, 21, 6), 9, skin);
  for (const offset of [-8, 0, 8])
    line(
      ...at(palm, -10 + offset, 7 - offset * 0.4),
      ...at(palm, -3 + offset, 11 - offset * 0.4),
      2,
      skinEdge,
    );
}

// The stop bubble overlaps the lower-right rim while clearing the corner.
const stopBubbleLeft = 254;
const stopBubbleTop = 318;
const bubbleCache = new Map();

function stopBubbleImage(scale) {
  if (bubbleCache.has(scale)) return bubbleCache.get(scale);
  const image = new PNG({ width: 160, height: 96 });
  const draw = painter(image, font);
  const points = bubbleOutline.map(([x, y]) => [
    80 + x * scale,
    48 + y * scale,
  ]);
  draw.polygon(points, [255, 255, 255]);
  points.forEach(([x, y], index) => {
    const next = points[(index + 1) % points.length];
    draw.line(x, y, ...next, 2.5 * scale, bubbleInk);
  });
  draw.text(XP_KO.wheelStopLabel, 80, 48 + 12 * scale, 34 * scale, bubbleInk, {
    align: 'center',
    maxWidth: 94 * scale,
  });
  bubbleCache.set(scale, image);
  return image;
}

function drawNote({ circle, line }, x, y, color) {
  circle(x, y, 4, color);
  line(x + 3.2, y, x + 3.2, y - 13, 2, color);
  line(x + 3.2, y - 13, x + 8.5, y - 8.5, 2, color);
}

// The singing bubble sits at one o'clock; its tail leaves the bubble's top
// centre (twelve o'clock) and flicks towards the upper left.
const songBounds = { x: 208, y: 0, width: 224, height: 112 };
const songCache = new Map();

function drawSongBubble(draw, pose, offsetX = 0, offsetY = 0) {
  const top = 38 - pose * 3 - offsetY;
  const left = 240 - offsetX;
  const boxWidth = 160;
  const boxHeight = 60;
  draw.polygon(
    [
      [left + 64, top + 6],
      [left + 96, top + 6],
      [left + 38, top - 25],
    ],
    bubbleInk,
  );
  draw.rounded(left, top, boxWidth, boxHeight, 22, bubbleInk);
  draw.rounded(
    left + 2.5,
    top + 2.5,
    boxWidth - 5,
    boxHeight - 5,
    20,
    [255, 255, 255],
  );
  draw.polygon(
    [
      [left + 68, top + 6],
      [left + 92, top + 6],
      [left + 44, top - 18],
    ],
    [255, 255, 255],
  );
  XP_KO.wheelSpinSong.forEach((line, index) =>
    draw.text(line, left + boxWidth / 2, top + 27 + index * 24, 21, bubbleInk, {
      align: 'center',
      maxWidth: boxWidth - 24,
    }),
  );
  drawNote(draw, left - 16, top + 24 + pose * 6, [255, 222, 108]);
  drawNote(draw, left + 128, top - 8 - pose * 4, [250, 146, 190]);
}

// Rendering over black and white recovers exact anti-aliased coverage.
function songOverlay(pose) {
  if (songCache.has(pose)) return songCache.get(pose);
  const { x, y, width: w, height: h } = songBounds;
  const [dark, light] = [0, 255].map((shade) => {
    const image = new PNG({ width: w, height: h });
    image.data.fill(shade);
    drawSongBubble(painter(image, font), pose, x, y);
    return image.data;
  });
  const overlay = new Float32Array(w * h * 4);
  for (let pixel = 0; pixel < w * h; pixel += 1) {
    const offset = pixel * 4;
    const alpha = 1 - (light[offset] - dark[offset]) / 255;
    overlay[offset + 3] = alpha;
    for (let channel = 0; channel < 3; channel += 1)
      overlay[offset + channel] =
        alpha > 0 ? dark[offset + channel] / alpha : 0;
  }
  songCache.set(pose, overlay);
  return overlay;
}

function blend(image, overlay, left, top, w, h) {
  for (let y = 0; y < h; y += 1)
    for (let x = 0; x < w; x += 1) {
      const source = (y * w + x) * 4;
      const alpha = overlay[source + 3];
      if (alpha <= 0) continue;
      const target = ((y + top) * width + x + left) * 4;
      for (let channel = 0; channel < 3; channel += 1)
        image.data[target + channel] = Math.round(
          image.data[target + channel] * (1 - alpha) +
            overlay[source + channel] * alpha,
        );
    }
}

function* frameImageSteps(items, segments, frame) {
  const image = new PNG({ width, height });
  image.data.set((yield* discImageSteps(items, segments)).data);
  const draw = painter(image, font);
  if (frame.stopped) {
    const segment = segments[frame.winnerSlice];
    for (let top = cy - inner; top < cy + inner; top += 16) {
      draw.paint(
        cx - inner,
        top,
        cx + inner,
        Math.min(top + 16, cy + inner),
        [255, 250, 210],
        (x, y) => {
          const dx = x - cx;
          const dy = y - cy;
          const radius = Math.hypot(dx, dy);
          const angle = angleFrom(dx, dy, segments[0].start);
          if (
            radius > inner ||
            radius < hub ||
            angle < segment.start ||
            angle > segment.end
          )
            return 0;
          const distance = Math.min(
            inner - radius,
            (angle - segment.start) * radius,
            (segment.end - angle) * radius,
            radius - hub,
          );
          return clamp(3.5 - distance);
        },
      );
      yield;
    }
  }
  drawArm(draw, frame.fingerAngle);
  yield;
  if (frame.songPose !== undefined) {
    const { x, y, width: w, height: h } = songBounds;
    blend(image, songOverlay(frame.songPose), x, y, w, h);
  }
  if (frame.stopScale > 0) {
    const overlay = stopBubbleImage(frame.stopScale);
    for (let y = 0; y < overlay.height; y += 1)
      for (let x = 0; x < overlay.width; x += 1) {
        const source = (y * overlay.width + x) * 4;
        const alpha = overlay.data[source + 3] / 255;
        if (alpha === 0) continue;
        const target = ((y + stopBubbleTop) * width + x + stopBubbleLeft) * 4;
        for (let channel = 0; channel < 3; channel += 1)
          image.data[target + channel] = Math.round(
            image.data[target + channel] * (1 - alpha) +
              overlay.data[source + channel] * alpha,
          );
      }
  }
  return image;
}

export function wheelFrames(
  items,
  { start, winner, landing = 0, rotation = 0, slice = 0 },
) {
  const segments = wheelSegments(items, rotation);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(winner) ||
    start < 0 ||
    winner < 0 ||
    start >= items.length ||
    winner >= items.length ||
    items[winner].weight === 0 ||
    !Number.isSafeInteger(slice) ||
    slice < 0 ||
    !Number.isFinite(landing) ||
    Math.abs(landing) > 0.35
  )
    throw new Error('Invalid wheel stop.');
  const initial = segments.find(({ itemIndex }) => itemIndex === start).center;
  const winners = segments
    .map((segment, index) => ({ ...segment, index }))
    .filter(({ itemIndex }) => itemIndex === winner);
  const segment = winners[slice % winners.length];
  const target = segment.center + landing * (segment.end - segment.start);
  const travel = 4 * TAU + modulo(target - initial, TAU);
  const totalSteps = frameSteps.reduce((sum, step) => sum + step, 0);
  let moved = 0;
  return frameDelays.map((delay, index) => {
    moved += frameSteps[index];
    const pop = index - stopFrame;
    return {
      delay,
      fingerAngle:
        index === frameDelays.length - 1
          ? initial + travel
          : initial + (travel * moved) / totalSteps,
      winner,
      winnerSlice: segment.index,
      stopScale: pop < 0 ? 0 : pop === 0 ? 0.6 : pop === 1 ? 1.15 : 1,
      ...(pop < 0 ? { songPose: Math.floor(index / 3) % 2 } : {}),
      stopped: index === frameDelays.length - 1,
    };
  });
}

export function wheelStopAngle(items, frames, rotation = 0) {
  const segments = wheelSegments(items, rotation);
  const base = segments[0].start;
  const angle = base + modulo(frames.at(-1).fingerAngle - base, TAU);
  const stopped = segments.find(
    ({ start, end }) => end > start && angle >= start && angle < end,
  );
  return stopped?.itemIndex ?? -1;
}

export function wheelAnimationImage(items, stop) {
  return imageStepsSync(wheelAnimationImageSteps(items, stop));
}

export function* wheelAnimationImageSteps(items, stop) {
  const segments = wheelSegments(items, stop.rotation);
  const frames = wheelFrames(items, stop);
  // Keep only palette samples, not all thirty full RGBA frames.
  const samples = new Map();
  for (const index of [0, Math.floor(frames.length / 2), frames.length - 1]) {
    samples.set(index, yield* frameImageSteps(items, segments, frames[index]));
    yield;
  }
  const palette = quantize(
    Buffer.concat([...samples.values()].map((image) => image.data)),
    WHEEL_GIF_COLORS - 1,
  );
  yield;
  // gifenc's applyPalette maps whole RGB565 bins by the first pixel it meets,
  // which can recolor unchanged wheel areas between frames. Map exact colors
  // with one shared cache so identical pixels stay identical in every frame.
  const cache = new Map();
  const indexed = (data) => {
    const output = new Uint8Array(data.length / 4);
    for (let pixel = 0; pixel < output.length; pixel += 1) {
      const offset = pixel * 4;
      const key =
        (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
      let index = cache.get(key);
      if (index === undefined) {
        index = nearestColorIndex(palette, [
          data[offset],
          data[offset + 1],
          data[offset + 2],
        ]);
        cache.set(key, index);
      }
      output[pixel] = index;
    }
    return output;
  };
  // Unchanged pixels become transparent over the kept previous frame, so only
  // the moving arm and bubbles are encoded after the first frame.
  const transparentIndex = palette.length;
  const fullPalette = [...palette, [0, 0, 0]];
  while (fullPalette.length & (fullPalette.length - 1))
    fullPalette.push([0, 0, 0]);
  const gif = GIFEncoder();
  let previous;
  for (let index = 0; index < frames.length; index += 1) {
    const image =
      samples.get(index) ??
      (yield* frameImageSteps(items, segments, frames[index]));
    samples.delete(index);
    const current = indexed(image.data);
    const output = previous ? current.slice() : current;
    if (previous)
      for (let pixel = 0; pixel < output.length; pixel += 1)
        if (current[pixel] === previous[pixel])
          output[pixel] = transparentIndex;
    previous = current;
    gif.writeFrame(output, width, height, {
      palette: fullPalette,
      delay: frames[index].delay,
      repeat: -1,
      transparent: index > 0,
      transparentIndex,
      dispose: 1,
    });
    yield;
  }
  gif.finish();
  return Buffer.from(gif.bytes());
}

export function wheelResultImage(items, stop) {
  return imageStepsSync(wheelResultImageSteps(items, stop));
}

export function* wheelResultImageSteps(items, stop) {
  const image = yield* frameImageSteps(
    items,
    wheelSegments(items, stop.rotation),
    wheelFrames(items, stop).at(-1),
  );
  return PNG.sync.write(image);
}
