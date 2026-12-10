import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';
import encodedFont from './xp-attendance-font.js';
import { XP_KO } from './xp-locale-ko.js';

const font = PNG.sync.read(Buffer.from(encodedFont.image, 'base64'));
const { glyphs } = encodedFont;
const copy = XP_KO.attendanceCard;
const width = 768;
const navy = [10, 17, 32];
const panel = [17, 29, 47];
const border = [42, 60, 80];
const white = [241, 249, 255];
const muted = [170, 191, 211];
const future = [130, 151, 173];
const mint = [128, 246, 213];
const amber = [255, 210, 126];
const blue = [163, 185, 255];
const coral = [255, 169, 177];
const mintShade = [26, 61, 65];

const clamp = (value) => Math.max(0, Math.min(1, value));

function painter(image) {
  const { width: w, height: h, data } = image;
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
        const alpha = clamp(coverage(x + 0.5, y + 0.5));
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
        throw new Error('Unsupported attendance image character.');
      return sum + glyphs[char].advance;
    }, 0);
  const text = (
    value,
    x,
    baseline,
    size,
    color = white,
    { align = 'left', maxWidth = Infinity } = {},
  ) => {
    const measured = measure(value);
    const scale = Math.min(size / encodedFont.size, maxWidth / measured);
    let left =
      x -
      measured * scale * (align === 'center' ? 0.5 : align === 'right' ? 1 : 0);
    const top = baseline - encodedFont.baseline * scale;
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
  return { rounded, circle, line, polygon, text };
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

export function attendanceImage({ today, days, streak, total, best }) {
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

  const xDistances = Array.from(
    { length: width },
    (_, x) => ((x - 705) / 650) ** 2,
  );
  for (let y = 0; y < height; y += 1) {
    const dy = ((y - 85) / 420) ** 2;
    for (let x = 0; x < width; x += 1) {
      const glow = Math.max(0, 1 - Math.sqrt(xDistances[x] + dy));
      const offset = (y * width + x) * 4;
      image.data[offset] = navy[0] + 9 * glow;
      image.data[offset + 1] = navy[1] + 26 * glow;
      image.data[offset + 2] = navy[2] + 31 * glow;
      image.data[offset + 3] = 255;
    }
  }

  rounded(32, 30, 50, 50, 16, mintShade);
  icon('calendar', 57, 55, mint, 27);
  text(copy.title, 96, 68, 38);
  rounded(544, 37, 192, 38, 19, border, 1);
  text(copy.month(year, month), 640, 63, 22, muted, {
    align: 'center',
    maxWidth: 175,
  });

  rounded(32, 98, 704, 158, 24, [17, 39, 50]);
  rounded(32, 98, 704, 158, 24, [47, 87, 94], 1);
  rounded(48, 114, 34, 34, 11, mintShade);
  icon('bolt', 65, 131, mint, 19);
  text(XP_KO.attendanceStreakLabel, 94, 139, 24, mint);
  const valueWidth = text(XP_KO.numberValue(streak), 54, 219, 74, white, {
    maxWidth: 290,
  });
  text(copy.dayUnit, 62 + valueWidth, 216, 32, mint);

  text(copy.progressLabel, 408, 137, 22, muted);
  text(copy.progress(streak, best), 704, 222, 24, white, {
    align: 'right',
    maxWidth: streak > 0 && streak === best ? 150 : 295,
  });
  rounded(408, 155, 296, 10, 5, border);
  if (streak > 0 && best > 0)
    rounded(408, 155, 296 * clamp(streak / best), 10, 5, mint);
  if (streak > 0 && streak === best) {
    rounded(408, 184, 138, 38, 19, mintShade);
    icon('star', 429, 203, amber, 16);
    text(copy.record, 445, 210, 19, amber);
  }

  const stats = [
    [copy.currentMonth, copy.days(days.length), 'calendar', mint, mintShade],
    [copy.total, copy.count(total), 'layers', blue, [39, 50, 83]],
    [copy.best, copy.days(best), 'trophy', amber, [63, 51, 49]],
  ];
  stats.forEach(([label, value, symbol, color, tint], i) => {
    const x = 32 + i * 237;
    rounded(x, 272, 230, 82, 17, panel);
    rounded(x + 12, 289, 47, 47, 14, tint);
    icon(symbol, x + 35.5, 312.5, color, 23);
    text(label, x + 71, 302, 19, muted);
    text(value, x + 71, 334, 32, white, { maxWidth: 147 });
  });

  rounded(32, 372, 704, height - 397, 22, panel);
  line(51, 425, 717, 425, 1, border);
  const centers = Array.from({ length: 7 }, (_, i) => 90 + i * 98);
  copy.weekdays.forEach((label, i) =>
    text(label, centers[i], 407, 22, i === 0 ? coral : i === 6 ? blue : muted, {
      align: 'center',
    }),
  );

  const attended = new Set(days.map((value) => Number(value.slice(-2))));
  for (let date = 1; date <= count; date += 1) {
    const slot = first + date - 1;
    const x = centers[slot % 7];
    const y = 454 + Math.floor(slot / 7) * 58;
    const checked = attended.has(date);
    const isToday = date === day;
    if (checked) {
      rounded(x - 42, y - 17, 84, 43, 12, isToday ? mint : mintShade);
      circle(x + 24, y + 4, 9, isToday ? navy : mint);
      icon('check', x + 24, y + 4, isToday ? mint : navy, 16);
    } else if (isToday) {
      rounded(x - 42, y - 17, 84, 43, 12, mint, 1.5);
    } else if (date < day) {
      circle(x, y + 19, 1.5, future);
    }
    text(
      String(date),
      checked ? x - 10 : x,
      y + 11,
      24,
      checked
        ? isToday
          ? navy
          : mint
        : isToday
          ? mint
          : date > day
            ? future
            : muted,
      { align: 'center' },
    );
  }
  return PNG.sync.write(image, { deflateLevel: 3, filterType: 4 });
}
