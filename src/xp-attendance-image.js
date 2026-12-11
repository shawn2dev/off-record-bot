import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';
import encodedFont from './xp-attendance-font.js';
import { XP_KO } from './xp-locale-ko.js';

const attendanceFont = decodeFont(encodedFont);
const copy = XP_KO.attendanceCard;
const width = 768;
const SEOUL = Object.freeze({ latitude: 37.5665, longitude: 126.978 });
const KST_OFFSET_MINUTES = 540;
const TWILIGHT_HALF_WINDOW_MINUTES = 60;

const THEMES = Object.freeze({
  day: {
    embedColor: 0x3898f0,
    sky: [
      [0, [104, 190, 255]],
      [0.45, [170, 222, 255]],
      [1, [226, 244, 255]],
    ],
    glow: [255, 247, 214],
    glowStrength: 0.55,
    text: [30, 52, 88],
    muted: [88, 110, 145],
    future: [150, 168, 196],
    accent: [40, 140, 235],
    accentInk: [255, 255, 255],
    accentTint: [214, 236, 255],
    hero: [255, 255, 255, 0.82],
    heroEdge: [255, 255, 255],
    panel: [255, 255, 255, 0.78],
    track: [205, 224, 245],
    chip: [255, 255, 255, 0.6],
    sunday: [232, 92, 108],
    saturday: [64, 112, 232],
    stats: [
      [40, 140, 235],
      [124, 98, 232],
      [242, 150, 40],
    ],
    statTints: [
      [214, 236, 255],
      [232, 226, 255],
      [255, 238, 212],
    ],
    gold: [242, 150, 40],
    goldTint: [255, 238, 212],
  },
  twilight: {
    embedColor: 0xff9a8b,
    sky: [
      [0, [66, 46, 122]],
      [0.4, [176, 86, 140]],
      [0.75, [242, 128, 118]],
      [1, [255, 178, 120]],
    ],
    glow: [255, 214, 150],
    glowStrength: 0.35,
    text: [255, 246, 240],
    muted: [246, 208, 214],
    future: [214, 170, 186],
    accent: [255, 196, 140],
    accentInk: [70, 36, 78],
    accentTint: [104, 56, 104],
    hero: [52, 28, 72, 0.62],
    heroEdge: [255, 196, 170],
    panel: [48, 26, 66, 0.66],
    track: [104, 66, 110],
    chip: [255, 255, 255, 0.14],
    sunday: [255, 156, 170],
    saturday: [190, 186, 255],
    stats: [
      [255, 196, 140],
      [255, 162, 196],
      [255, 226, 130],
    ],
    statTints: [
      [104, 56, 104],
      [110, 48, 98],
      [110, 70, 80],
    ],
    gold: [255, 226, 130],
    goldTint: [110, 70, 80],
  },
  night: {
    embedColor: 0xa8b8ff,
    sky: [
      [0, [16, 20, 56]],
      [0.6, [12, 16, 42]],
      [1, [8, 10, 28]],
    ],
    glow: [92, 84, 190],
    glowStrength: 0.4,
    text: [240, 244, 255],
    muted: [172, 182, 222],
    future: [116, 126, 168],
    accent: [176, 196, 255],
    accentInk: [18, 22, 58],
    accentTint: [42, 50, 104],
    hero: [30, 36, 84, 0.78],
    heroEdge: [92, 104, 180],
    panel: [24, 30, 70, 0.8],
    track: [52, 60, 112],
    chip: [255, 255, 255, 0.08],
    sunday: [255, 160, 176],
    saturday: [150, 182, 255],
    stats: [
      [176, 196, 255],
      [208, 170, 255],
      [255, 220, 130],
    ],
    statTints: [
      [42, 50, 104],
      [56, 44, 104],
      [68, 58, 70],
    ],
    gold: [255, 220, 130],
    goldTint: [68, 58, 70],
  },
});

const radians = (degrees) => (degrees * Math.PI) / 180;

// NOAA solar approximation; minutes after KST midnight for Seoul.
export function seoulSunTimes(today) {
  const [year, month, day] = today.split('-').map(Number);
  const start = Date.UTC(year, 0, 1);
  const dayOfYear = Math.round(
    (Date.UTC(year, month - 1, day) - start) / 86400000,
  );
  const gamma = ((2 * Math.PI) / 365) * dayOfYear;
  const equation =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const declination =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  const latitude = radians(SEOUL.latitude);
  const hourAngle =
    (Math.acos(
      Math.cos(radians(90.833)) / (Math.cos(latitude) * Math.cos(declination)) -
        Math.tan(latitude) * Math.tan(declination),
    ) *
      180) /
    Math.PI;
  const at = (angle) =>
    720 - 4 * (SEOUL.longitude + angle) - equation + KST_OFFSET_MINUTES;
  return { sunrise: at(hourAngle), sunset: at(-hourAngle) };
}

export function attendancePhase(timestamp) {
  const local = new Date(timestamp + KST_OFFSET_MINUTES * 60000);
  const today = local.toISOString().slice(0, 10);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const { sunrise, sunset } = seoulSunTimes(today);
  if (
    Math.abs(minutes - sunrise) <= TWILIGHT_HALF_WINDOW_MINUTES ||
    Math.abs(minutes - sunset) <= TWILIGHT_HALF_WINDOW_MINUTES
  )
    return 'twilight';
  return minutes > sunrise && minutes < sunset ? 'day' : 'night';
}

export const attendanceEmbedColor = (phase) =>
  (THEMES[phase] ?? THEMES.night).embedColor;

const clamp = (value) => Math.max(0, Math.min(1, value));

export function decodeFont(encoded) {
  return {
    ...encoded,
    image: PNG.sync.read(Buffer.from(encoded.image, 'base64')),
  };
}

export function painter(image, atlas = attendanceFont) {
  const { width: w, height: h, data } = image;
  const { image: font, glyphs } = atlas;
  const pixel = (x, y, color, alpha = 1) => {
    const offset = (y * w + x) * 4;
    if (alpha >= 1) {
      data[offset] = color[0];
      data[offset + 1] = color[1];
      data[offset + 2] = color[2];
    } else {
      for (let i = 0; i < 3; i += 1) {
        data[offset + i] = Math.round(
          data[offset + i] + (color[i] - data[offset + i]) * alpha,
        );
      }
    }
    data[offset + 3] = 255;
  };
  const paint = (left, top, right, bottom, color, coverage) => {
    const startX = Math.max(0, Math.floor(left));
    const endX = Math.min(w, right);
    const endY = Math.min(h, bottom);
    for (let y = Math.max(0, Math.floor(top)); y < endY; y += 1)
      for (let x = startX; x < endX; x += 1) {
        const alpha = clamp(coverage(x + 0.5, y + 0.5)) * (color[3] ?? 1);
        if (alpha > 0) pixel(x, y, color, alpha);
      }
  };
  const rounded = (x, y, w, h, r, color, thickness) => {
    const radius = Math.min(r, w / 2, h / 2);
    paint(x, y, x + w, y + h, color, (px, py) => {
      const dx = Math.max(x + radius - px, px - x - w + radius);
      const dy = Math.max(y + radius - py, py - y - h + radius);
      const distance =
        (dx > 0 && dy > 0 ? Math.sqrt(dx * dx + dy * dy) : Math.max(dx, dy)) -
        radius;
      return Math.min(
        0.5 - distance,
        thickness === undefined ? 1 : distance + thickness + 0.5,
      );
    });
  };
  const circle = (x, y, radius, color, thickness = radius) =>
    paint(x - radius, y - radius, x + radius, y + radius, color, (px, py) => {
      const distance = Math.hypot(px - x, py - y);
      return Math.min(
        radius + 0.5 - distance,
        thickness < radius ? distance - radius + thickness + 0.5 : 1,
      );
    });
  const line = (x1, y1, x2, y2, thickness, color) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const radius = thickness / 2;
    paint(
      Math.min(x1, x2) - radius,
      Math.min(y1, y2) - radius,
      Math.max(x1, x2) + radius,
      Math.max(y1, y2) + radius,
      color,
      (x, y) => {
        const t = clamp(((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy));
        return radius + 0.5 - Math.hypot(x - x1 - t * dx, y - y1 - t * dy);
      },
    );
  };
  const polygon = (points, color) => {
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    paint(
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
      color,
      (x, y) => {
        // Subpixel samples give small filled icons clean diagonal edges.
        let hits = 0;
        for (const ox of [-0.25, 0.25])
          for (const oy of [-0.25, 0.25]) {
            const px = x + ox;
            const py = y + oy;
            let inside = false;
            for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
              const [ax, ay] = points[i];
              const [bx, by] = points[j];
              if (
                ay > py !== by > py &&
                px < ax + ((py - ay) * (bx - ax)) / (by - ay)
              )
                inside = !inside;
            }
            if (inside) hits += 1;
          }
        return hits / 4;
      },
    );
  };

  const measure = (value) =>
    [...value].reduce((sum, char) => {
      if (!Object.hasOwn(glyphs, char))
        throw new Error('Unsupported image text character.');
      return sum + glyphs[char].advance;
    }, 0);
  const text = (
    value,
    x,
    baseline,
    size,
    color,
    { align = 'left', maxWidth = Infinity } = {},
  ) => {
    const measured = measure(value);
    const scale = Math.min(size / atlas.size, maxWidth / measured);
    let left =
      x -
      measured * scale * (align === 'center' ? 0.5 : align === 'right' ? 1 : 0);
    const top = baseline - atlas.baseline * scale;
    for (const char of value) {
      const glyph = glyphs[char];
      paint(
        left,
        top,
        left + glyph.width * scale,
        top + font.height * scale,
        color,
        (px, py) => {
          let alpha = 0;
          for (const ox of [-0.25, 0.25])
            for (const oy of [-0.25, 0.25]) {
              const sx = Math.floor((px + ox - left) / scale);
              const sy = Math.floor((py + oy - top) / scale);
              if (sx >= 0 && sx < glyph.width && sy >= 0 && sy < font.height)
                alpha += font.data[(sy * font.width + glyph.x + sx) * 4 + 3];
            }
          return alpha / 1020;
        },
      );
      left += glyph.advance * scale;
    }
    return measured * scale;
  };
  return { paint, rounded, circle, line, polygon, text };
}

function drawIcon(
  { rounded, line, circle, polygon },
  kind,
  x,
  y,
  color,
  size = 24,
) {
  const s = size / 24;
  const path = (points, thickness = 2) => {
    for (let i = 1; i < points.length; i += 1) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      line(
        x + ax * s,
        y + ay * s,
        x + bx * s,
        y + by * s,
        thickness * s,
        color,
      );
    }
  };
  const dot = (dx, dy, r) => circle(x + dx * s, y + dy * s, r * s, color);
  const fill = (points) =>
    polygon(
      points.map(([dx, dy]) => [x + dx * s, y + dy * s]),
      color,
    );
  if (kind === 'check') {
    path(
      [
        [-7, 0],
        [-2, 5],
        [8, -5],
      ],
      2.5,
    );
  } else if (kind === 'calendar') {
    path([
      [-5, -10],
      [-5, -5],
    ]);
    path([
      [5, -10],
      [5, -5],
    ]);
    path([
      [-10, -3],
      [10, -3],
    ]);
    rounded(x - 10 * s, y - 7 * s, 20 * s, 17 * s, 4 * s, color, 1.65 * s);
    dot(-4, 3, 1.25);
    dot(1, 3, 1.25);
    dot(6, 3, 1.25);
  } else if (kind === 'layers') {
    path([
      [-10, -3],
      [0, -9],
      [10, -3],
      [0, 3],
      [-10, -3],
    ]);
    path([
      [-10, 1],
      [0, 7],
      [10, 1],
    ]);
    path([
      [-10, 5],
      [0, 11],
      [10, 5],
    ]);
  } else if (kind === 'trophy') {
    path([
      [-6, -8],
      [-11, -8],
      [-11, -3],
      [-8, 0],
      [-5, 0],
    ]);
    path([
      [6, -8],
      [11, -8],
      [11, -3],
      [8, 0],
      [5, 0],
    ]);
    fill([
      [-7, -10],
      [7, -10],
      [7, -2],
      [5, 2],
      [0, 5],
      [-5, 2],
      [-7, -2],
    ]);
    path([
      [0, 3],
      [0, 9],
      [-5, 9],
      [5, 9],
    ]);
  } else if (kind === 'bolt') {
    fill([
      [2, -12],
      [-9, 2],
      [-1, 2],
      [-3, 12],
      [10, -2],
      [2, -2],
    ]);
  } else if (kind === 'star') {
    fill([
      [0, -12],
      [3, -3],
      [12, 0],
      [3, 3],
      [0, 12],
      [-3, 3],
      [-12, 0],
      [-3, -3],
    ]);
  }
}

function hash(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function paintSky(image, theme) {
  const { width: w, height: h, data } = image;
  const stops = theme.sky;
  for (let y = 0; y < h; y += 1) {
    const t = y / (h - 1);
    let index = 1;
    while (index < stops.length - 1 && stops[index][0] < t) index += 1;
    const [from, start] = stops[index - 1];
    const [to, end] = stops[index];
    const mix = clamp((t - from) / (to - from));
    const base = start.map((value, i) => value + (end[i] - value) * mix);
    const dy = ((y - 70) / 360) ** 2;
    for (let x = 0; x < w; x += 1) {
      const glow =
        theme.glowStrength *
        Math.max(0, 1 - Math.sqrt(((x - 640) / 560) ** 2 + dy)) ** 1.6;
      const offset = (y * w + x) * 4;
      for (let i = 0; i < 3; i += 1)
        data[offset + i] = Math.round(
          base[i] + (theme.glow[i] - base[i]) * glow,
        );
      data[offset + 3] = 255;
    }
  }
}

const PANELS = [
  [32, 98, 736, 256],
  [32, 272, 736, 354],
  [32, 372, 736, Infinity],
  [544, 37, 736, 75],
];

function paintScenery({ paint, circle, line }, phase, theme, height, seed) {
  const random = hash(seed);
  const halo = (cx, cy, radius, color, strength) =>
    paint(
      cx - radius,
      cy - radius,
      cx + radius,
      cy + radius,
      color,
      (x, y) =>
        strength * Math.max(0, 1 - Math.hypot(x - cx, y - cy) / radius) ** 2,
    );
  if (phase !== 'day') {
    const count = phase === 'night' ? 90 : 34;
    for (let i = 0; i < count; i += 1) {
      const x = random() * width;
      const y = random() * (phase === 'night' ? height : 260);
      const size = random();
      // Stars stay in the open sky so panels never show sparkles behind text.
      if (
        PANELS.some(
          ([left, top, right, bottom]) =>
            x > left - 6 && x < right + 6 && y > top - 6 && y < bottom + 6,
        )
      )
        continue;
      const tone = phase === 'night' ? [255, 255, 255] : [255, 236, 214];
      if (size > 0.9) {
        line(x - 4, y, x + 4, y, 1.2, [...tone, 0.7]);
        line(x, y - 4, x, y + 4, 1.2, [...tone, 0.7]);
      }
      circle(x, y, 0.7 + size * 1.1, [...tone, 0.35 + size * 0.5]);
    }
  }
  if (phase === 'night') {
    const [cx, cy, r] = [490, 56, 21];
    halo(cx, cy, r + 30, [255, 226, 160], 0.35);
    paint(cx - r, cy - r, cx + r, cy + r, [255, 226, 150], (x, y) =>
      Math.min(
        r + 0.5 - Math.hypot(x - cx, y - cy),
        Math.hypot(x - cx - 10, y - cy + 7) - r * 0.86 + 0.5,
      ),
    );
  } else if (phase === 'day') {
    const [cx, cy] = [490, 56];
    halo(cx, cy, 52, [255, 246, 190], 0.6);
    for (let i = 0; i < 8; i += 1) {
      const angle = (i * Math.PI) / 4;
      line(
        cx + Math.cos(angle) * 22,
        cy + Math.sin(angle) * 22,
        cx + Math.cos(angle) * 29,
        cy + Math.sin(angle) * 29,
        3.4,
        [255, 196, 64],
      );
    }
    circle(cx, cy, 16, [255, 204, 72]);
    circle(cx - 4, cy - 4, 6, [255, 232, 150, 0.8]);
    const cloud = (x, y, s, alpha) => {
      for (const [dx, dy, r] of [
        [-18, 4, 12],
        [0, -4, 17],
        [19, 3, 13],
        [8, 8, 12],
        [-8, 9, 11],
      ])
        circle(x + dx * s, y + dy * s, r * s, [255, 255, 255, alpha]);
    };
    cloud(395, 74, 0.8, 0.85);
    cloud(712, 16, 0.9, 0.6);
    cloud(330, 18, 0.55, 0.5);
  } else {
    const [cx, cy, r] = [490, 70, 22];
    halo(cx, cy, r + 44, [255, 214, 150], 0.5);
    paint(cx - r, cy - r, cx + r, cy, [255, 196, 110], (x, y) =>
      Math.min(r + 0.5 - Math.hypot(x - cx, y - cy), cy - y + 0.5),
    );
    line(cx - 46, cy + 2, cx + 46, cy + 2, 2.4, [255, 220, 170, 0.9]);
    line(cx - 32, cy + 9, cx + 32, cy + 9, 2, [255, 220, 170, 0.6]);
    line(cx - 18, cy + 15, cx + 18, cy + 15, 1.6, [255, 220, 170, 0.35]);
  }
}

export function attendanceImage({
  today,
  days,
  streak,
  total,
  best,
  phase = 'night',
}) {
  const theme = THEMES[phase] ?? THEMES.night;
  const [year, month, day] = today.split('-').map(Number);
  const [first, count] = [
    new Date(`${today.slice(0, 7)}-01T00:00:00Z`).getUTCDay(),
    new Date(Date.UTC(year, month, 0)).getUTCDate(),
  ];
  const weeks = Math.ceil((first + count) / 7);
  const height = 466 + weeks * 58;
  const image = new PNG({ width, height });
  const draw = painter(image);
  const { rounded, circle, line, text } = draw;
  const icon = (...args) => drawIcon(draw, ...args);
  const { accent, accentInk, accentTint } = theme;

  paintSky(image, theme);
  paintScenery(draw, phase, theme, height, year * 10000 + month * 100);

  rounded(32, 30, 50, 50, 18, accentTint);
  icon('calendar', 57, 55, accent, 27);
  text(copy.title, 96, 68, 40, theme.text);
  rounded(544, 37, 192, 38, 19, theme.chip);
  text(copy.month(year, month), 640, 64, 23, theme.text, {
    align: 'center',
    maxWidth: 175,
  });

  rounded(32, 98, 704, 158, 26, theme.hero);
  rounded(32, 98, 704, 158, 26, [...theme.heroEdge, 0.55], 1.2);
  rounded(48, 114, 34, 34, 12, accentTint);
  icon('bolt', 65, 131, accent, 19);
  text(XP_KO.attendanceStreakLabel, 94, 140, 25, accent);
  const valueWidth = text(XP_KO.numberValue(streak), 54, 221, 78, theme.text, {
    maxWidth: 290,
  });
  text(copy.dayUnit, 62 + valueWidth, 217, 34, accent);

  text(copy.progressLabel, 408, 138, 23, theme.muted);
  text(copy.progress(streak, best), 704, 224, 26, theme.text, {
    align: 'right',
    maxWidth: streak > 0 && streak === best ? 150 : 295,
  });
  rounded(408, 155, 296, 12, 6, theme.track);
  if (streak > 0 && best > 0)
    rounded(408, 155, Math.max(12, 296 * clamp(streak / best)), 12, 6, accent);
  if (streak > 0 && streak === best) {
    rounded(408, 184, 140, 38, 19, theme.goldTint);
    icon('star', 429, 203, theme.gold, 16);
    text(copy.record, 446, 211, 21, theme.gold);
  }

  const stats = [
    [copy.currentMonth, copy.days(days.length), 'calendar'],
    [copy.total, copy.count(total), 'layers'],
    [copy.best, copy.days(best), 'trophy'],
  ];
  stats.forEach(([label, value, symbol], i) => {
    const x = 32 + i * 237;
    rounded(x, 272, 230, 82, 20, theme.panel);
    rounded(x + 12, 289, 47, 47, 16, theme.statTints[i]);
    icon(symbol, x + 35.5, 312.5, theme.stats[i], 23);
    text(label, x + 71, 303, 20, theme.muted);
    text(value, x + 71, 336, 33, theme.text, { maxWidth: 147 });
  });

  rounded(32, 372, 704, height - 397, 24, theme.panel);
  line(51, 425, 717, 425, 1, [...theme.muted, 0.35]);
  const centers = Array.from({ length: 7 }, (_, i) => 90 + i * 98);
  copy.weekdays.forEach((label, i) =>
    text(
      label,
      centers[i],
      408,
      23,
      i === 0 ? theme.sunday : i === 6 ? theme.saturday : theme.muted,
      { align: 'center' },
    ),
  );

  const attended = new Set(days.map((value) => Number(value.slice(-2))));
  for (let date = 1; date <= count; date += 1) {
    const slot = first + date - 1;
    const x = centers[slot % 7];
    const y = 454 + Math.floor(slot / 7) * 58;
    const checked = attended.has(date);
    const isToday = date === day;
    if (checked) {
      rounded(x - 42, y - 17, 84, 43, 14, isToday ? accent : accentTint);
      circle(x + 24, y + 4, 9, isToday ? accentInk : accent);
      icon('check', x + 24, y + 4, isToday ? accent : accentInk, 16);
    } else if (isToday) {
      rounded(x - 42, y - 17, 84, 43, 14, accent, 1.8);
    } else if (date < day) {
      circle(x, y + 19, 1.5, theme.future);
    }
    text(
      String(date),
      checked ? x - 10 : x,
      y + 12,
      25,
      checked
        ? isToday
          ? accentInk
          : accent
        : isToday
          ? accent
          : date > day
            ? theme.future
            : theme.muted,
      { align: 'center' },
    );
  }
  return PNG.sync.write(image, { deflateLevel: 3, filterType: 4 });
}
