import { XP_KO } from './xp-locale-ko.js';

const copy = XP_KO.profileCard;
const segmenter = new Intl.Segmenter('ko', { granularity: 'grapheme' });
const frames = new Map();
const ink = '#f3f5ff';
const muted = '#b6bfd4';

const escape = (value) =>
  String(value)
    .replace(/\p{Cc}/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
const hex = (rgb) =>
  `#${rgb.map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
const rgb = (color) => [(color >> 16) & 255, (color >> 8) & 255, color & 255];
const luminance = (color) =>
  color.reduce((sum, value, index) => {
    const channel = value / 255;
    return (
      sum +
      (channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4) *
        [0.2126, 0.7152, 0.0722][index]
    );
  }, 0);

export function contrastRatio(first, second) {
  const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

export function profilePalette(color) {
  const accent = rgb(color || 0x49dccf);
  const panel = accent.map(
    (value, index) => [11, 17, 27][index] + value * 0.075,
  );
  const chip = panel.map((value) => value + 2);
  let text = [...accent];
  while (
    Math.min(contrastRatio(text, chip), contrastRatio(text, [27, 37, 56])) < 4.5
  )
    text = text.map((value) => value + (255 - value) * 0.1);
  const badgeInk =
    contrastRatio(accent, [0, 0, 0]) >= contrastRatio(accent, [255, 255, 255])
      ? '#000000'
      : '#ffffff';
  const style =
    accent[0] > accent[1] * 1.25 && accent[0] > accent[2] * 1.1
      ? 'crimson'
      : accent[2] > accent[1] * 1.2
        ? 'arcane'
        : 'neon';
  return {
    accent: hex(accent),
    text: hex(text),
    badgeInk,
    style,
    panel: hex(panel),
    chip: hex(chip),
    line: hex(accent.map((value, index) => [14, 22, 32][index] + value * 0.25)),
  };
}

const unitWidth = (segment) =>
  /^(?:[\u0020-\u007e]|\p{Script=Latin})+$/u.test(segment) ? 0.62 : 1;

function fit(value, units) {
  const segments = [...segmenter.segment(String(value))].map(
    (item) => item.segment,
  );
  let width = 0;
  let result = '';
  for (const segment of segments) {
    width += unitWidth(segment);
    if (width > units) return `${result}…`;
    result += segment;
  }
  return result;
}

function wrap(value, units) {
  const lines = [''];
  let width = 0;
  for (const { segment } of segmenter.segment(value)) {
    const size = unitWidth(segment);
    if (segment === '\n' || width + size > units) {
      lines.push('');
      width = 0;
    }
    if (segment === '\n') continue;
    lines[lines.length - 1] += segment;
    width += size;
  }
  return lines;
}

const text = (x, y, value, size = 20, color = ink, weight = 500) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}">${escape(value)}</text>`;
const rect = (x, y, width, height, fill, stroke = 'none', radius = 14) =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}" stroke="${stroke}"/>`;
const number = (value, options = {}) =>
  XP_KO.numberValue(Math.abs(value) < 0.005 ? 0 : value, {
    maximumFractionDigits: 2,
    ...options,
  });
const endText = (x, y, value, size = 20, color = ink, weight = 500) =>
  `<text x="${x}" y="${y}" text-anchor="end" fill="${color}" font-size="${size}" font-weight="${weight}">${escape(value)}</text>`;
const rank = (value) =>
  value === null ? XP_KO.unranked : XP_KO.rankValue(value);
const xp = (value) => `${number(value)} xp`;
const numericSize = (value, size, width = 340) =>
  Math.min(
    size,
    width /
      [...segmenter.segment(String(value))].reduce(
        (sum, { segment }) => sum + unitWidth(segment),
        0,
      ),
  );

function frame(palette, admin, height) {
  const key = `${palette.accent}:${admin}:${height}`;
  if (frames.has(key)) return frames.get(key);
  const edge = admin ? '#efd28c' : palette.text;
  const radius = admin || palette.style === 'arcane' ? 22 : 0;
  const outline = (stroke, width, opacity = 1, inset = 16) =>
    palette.style === 'crimson' && !admin
      ? `<polygon points="${inset},${inset + 22} ${inset + 22},${inset} ${900 - inset - 22},${inset} ${900 - inset},${inset + 22} ${900 - inset},${height - inset - 22} ${900 - inset - 22},${height - inset} ${inset + 22},${height - inset} ${inset},${height - inset - 22}" fill="none" stroke="${stroke}" stroke-width="${width}" opacity="${opacity}"/>`
      : `<rect x="${inset}" y="${inset}" width="${900 - inset * 2}" height="${height - inset * 2}" rx="${radius}" fill="none" stroke="${stroke}" stroke-width="${width}" opacity="${opacity}"/>`;
  let result = `
    <defs>
      <linearGradient id="surface" x2="0.85" y2="1">
        <stop stop-color="${admin ? '#281930' : palette.panel}"/><stop offset="1" stop-color="${admin ? '#120d20' : '#030d16'}"/>
      </linearGradient>
      <radialGradient id="aura"><stop stop-color="${edge}" stop-opacity=".18"/><stop offset="1" stop-color="${edge}" stop-opacity="0"/></radialGradient>
      <clipPath id="auraClip"><rect x="29" y="29" width="842" height="${height - 58}" rx="${radius}"/></clipPath>
      <linearGradient id="bar">
        <stop stop-color="${palette.accent}" stop-opacity=".4"/><stop offset="1" stop-color="${palette.text}"/>
      </linearGradient>
      <linearGradient id="featured"><stop stop-color="${palette.accent}" stop-opacity=".13"/><stop offset="1" stop-color="${palette.accent}" stop-opacity=".02"/></linearGradient>
      <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32 0H0V32" fill="none" stroke="${palette.text}" stroke-opacity=".035"/></pattern>
    </defs>
    ${rect(16, 16, 868, height - 32, 'url(#surface)', 'none', radius)}
    ${rect(18, 18, 864, height - 36, 'url(#grid)', 'none', radius)}
    ${outline(edge, 12, 0.05)}${outline(edge, 6, 0.12)}${outline(edge, admin ? 3 : 2)}
    ${outline(edge, 1, 0.4, 27)}
    <ellipse cx="775" cy="85" rx="270" ry="280" fill="url(#aura)" clip-path="url(#auraClip)"/>
  `;
  for (const [x, y, sx, sy] of [
    [22, 22, 1, 1],
    [878, 22, -1, 1],
    [22, height - 22, 1, -1],
    [878, height - 22, -1, -1],
  ]) {
    if (admin)
      result += `<polygon points="${[
        [0, 0],
        [20, 8],
        [40, 0],
        [28, 20],
        [40, 40],
        [20, 28],
        [0, 40],
        [8, 20],
      ]
        .map(([dx, dy]) => `${x + sx * dx},${y + sy * dy}`)
        .join(' ')}" fill="${edge}"/>`;
    else if (palette.style === 'arcane')
      result += `<path d="M${x + sx * 10},${y - sy * 2} l${sx * 14},${sy * 14} l${-sx * 14},${sy * 14} l${-sx * 14},${-sy * 14} Z" fill="${palette.panel}" stroke="${edge}"/>`;
    else
      result += `<path d="M${x},${y + sy * 62} V${y} H${x + sx * 62}" fill="none" stroke="${edge}" stroke-width="3"/>`;
  }
  if (palette.style === 'arcane' || admin)
    for (const r of [74, 98, 123])
      result += `<circle cx="853" cy="105" r="${r}" fill="none" stroke="${palette.text}" stroke-opacity=".12"/>`;
  if (admin) {
    for (let y = 100; y < height - 80; y += 58)
      for (const x of [30, 870])
        result += `<path d="M${x},${y} v14 l6,12 l-6,12 l-6,-12 l6,-12 m0,24 v14" fill="none" stroke="${edge}" stroke-opacity=".45"/>`;
    for (let i = 0; i < 24; i++)
      result += `<circle cx="${48 + ((i * 137) % 800)}" cy="${65 + ((i * 211) % (height - 110))}" r="${i % 3 ? 1 : 2}" fill="${edge}" opacity=".5"/>`;
  }
  if (frames.size >= 32) frames.delete(frames.keys().next().value);
  frames.set(key, result);
  return result;
}

function seal(x, y, color, admin) {
  return `<g transform="translate(${x} ${y})" fill="none" stroke="${color}" stroke-width="1.5">
    ${admin ? '<path d="M-28 0L-104 -43l23 24-24-5 29 20-24 1 37 15-15 2 48 8M28 0l76-43-23 24 24-5-29 20 24 1-37 15 15 2-48 8M-37 12l-60-36M37 12l60-36"/>' : ''}
    <path d="M0 -44L44 0 0 44 -44 0Z M0 -31L31 0 0 31 -31 0Z"/>
    <circle r="23"/><path d="M0 -18L5 -5 18 0 5 5 0 18 -5 5 -18 0 -5 -5Z"/>
  </g>`;
}

function glyph(x, y, voice, color) {
  return `<g transform="translate(${x} ${y})" fill="none" stroke="${color}" stroke-width="1.5">${
    voice
      ? '<rect x="7" y="1" width="8" height="15" rx="4"/><path d="M3 10v3a8 8 0 0016 0v-3M11 21v4M6 25h10"/>'
      : '<path d="M1 2h22v16H8l-7 5Z M6 7h12 M6 12h8"/>'
  }</g>`;
}

const voiceTime = (ms) =>
  copy.voiceDuration(Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60);
const signed = (value, suffix, digits = 0) => {
  const displayed = Math.abs(value) < 0.005 ? 0 : value;
  return `${displayed > 0 ? '+' : ''}${number(displayed, { minimumFractionDigits: digits })}${suffix}`;
};

export function profileSvg(data, icon = null, avatar = null) {
  const palette = profilePalette(data.representative?.color ?? 0);
  const radius =
    data.admin || palette.style === 'arcane'
      ? 11
      : palette.style === 'crimson'
        ? 2
        : 6;
  const names = wrap(data.displayName, 14);
  const identityHeight = Math.max(170, 84 + names.length * 34);
  const role = data.representative;
  const hasIcon = Boolean(icon || role?.unicodeEmoji);
  const roleLines = wrap(role?.name ?? copy.noHiddenRole, hasIcon ? 27 : 30);
  const featuredHeight = 56 + roleLines.length * 32;
  const roleHeight = Math.max(1, Math.ceil(data.hiddenRoles.length / 3)) * 40;
  const tipLines = data.tip ? wrap(data.tip, 42) : [];
  const tipHeight = tipLines.length ? 18 + tipLines.length * 26 : 0;
  const height =
    1370 + identityHeight + featuredHeight + roleHeight + tipHeight;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="900" height="${height}" viewBox="0 0 900 ${height}" font-family="Noto Sans KR, Noto Sans Math, Noto Sans Symbols, Noto Sans Symbols 2, Noto Emoji, Noto Sans, Noto Serif Tibetan, Noto Sans Egyptian Hieroglyphs, Noto Sans Sinhala, Noto Sans Arabic, Noto Sans Canadian Aboriginal">
    ${rect(0, 0, 900, height, '#030911', 'none', 0)}
    ${frame(palette, data.admin, height)}
    ${text(60, 58, copy.brand, 16, data.admin ? '#efd28c' : palette.text, 700)}
    ${
      data.admin
        ? rect(738, 35, 105, 32, '#392b28', '#b99b5c', 5) +
          text(760, 58, copy.admin, 18, '#efd28c', 700)
        : endText(840, 58, copy.system, 14, muted)
    }
    <circle cx="65" cy="111" r="6" fill="#ff657b"/>
    <text x="84" y="124" font-family="JetBrains Mono" font-size="40" font-weight="700" fill="${data.admin ? '#ffe7a5' : ink}">${escape(copy.title)}</text>
    ${text(60, 162, copy.subtitle, 18, muted)}
    ${seal(766, 126, data.admin ? '#efd28c' : palette.text, data.admin)}
    <path d="M58 190H842" stroke="${palette.line}"/>
  `;
  let y = 210;
  const avatarY = y + 8;
  svg += `<defs><clipPath id="avatar"><rect x="60" y="${avatarY + 2}" width="150" height="150" rx="${data.admin || palette.style === 'arcane' ? 75 : 24}"/></clipPath></defs>`;
  svg += rect(
    58,
    avatarY,
    154,
    154,
    palette.panel,
    data.admin ? '#b99b5c' : palette.line,
    data.admin || palette.style === 'arcane' ? 77 : 26,
  );
  if (avatar)
    svg += `<image x="60" y="${avatarY + 2}" width="150" height="150" clip-path="url(#avatar)" xlink:href="data:image/png;base64,${avatar.toString('base64')}"/>`;
  else
    svg += `<path d="M135 ${avatarY + 35}l12 30 30 12-30 12-12 30-12-30-30-12 30-12Z" fill="${palette.text}"/>`;
  svg += text(232, y + 59, copy.nickname, 16, muted);
  names.forEach((name, index) => {
    svg += text(232, y + 96 + index * 34, name, 30, ink, 700);
  });
  svg += rect(691, y + 63, 151, 40, palette.panel, palette.line, 5);
  svg += `<text x="766.5" y="${y + 89}" text-anchor="middle" font-size="17" fill="${ink}">${escape(data.gender)}</text>`;
  y += identityHeight + 16;
  svg += rect(58, y, 784, featuredHeight, 'url(#featured)', 'none', radius);
  svg += `<path d="M59 ${y}v${featuredHeight}" stroke="${data.admin ? '#d9bc7a' : palette.text}" stroke-width="3"/>`;
  svg += text(78, y + 26, copy.representative, 16, muted);
  if (icon)
    svg += `<image x="78" y="${y + 42}" width="32" height="32" xlink:href="data:image/png;base64,${icon.toString('base64')}"/>`;
  else if (role?.unicodeEmoji)
    svg += `<text x="78" y="${y + 69}" fill="${palette.text}" font-family="Noto Emoji" font-size="30">${escape(role.unicodeEmoji)}</text>`;
  roleLines.forEach((line, index) => {
    svg += text(
      hasIcon ? 124 : 78,
      y + 68 + index * 32,
      line,
      25,
      palette.text,
      700,
    );
  });
  y += featuredHeight + 20;
  svg += text(58, y + 23, copy.hiddenRoles, 16, muted);
  if (!data.hiddenRoles.length)
    svg += text(180, y + 23, copy.noHiddenRole, 16, muted);
  data.hiddenRoles.forEach((entry, index) => {
    const x = 180 + (index % 3) * 220,
      row = y + Math.floor(index / 3) * 40;
    svg += rect(x, row, 211, 31, palette.chip, palette.line, 4);
    svg += text(
      x + 10,
      row + 22,
      fit(entry.name, 11.5),
      16,
      index === 0 ? palette.text : ink,
    );
  });
  y += roleHeight + 22;
  const section = (code, label) => {
    const value =
      text(58, y + 20, code, 13, palette.text, 700) +
      text(89, y + 20, label, 20, ink, 700) +
      `<path d="M${89 + Math.min(450, [...label].length * 21)} ${y + 15}H842" stroke="${palette.line}"/>`;
    y += 38;
    return value;
  };
  svg += section('01', copy.level);
  svg += rect(58, y, 784, 214 + tipHeight, palette.panel, palette.line, radius);
  svg +=
    text(80, y + 53, `Lv.`, 23, palette.text, 700) +
    text(128, y + 55, number(data.level.currentLevel), 49, ink, 700);
  svg += endText(
    842 - 22,
    y + 47,
    copy.targetLevel(data.level.targetLevel),
    21,
    ink,
    700,
  );
  svg +=
    text(80, y + 96, copy.currentXp, 16, muted) +
    text(
      80,
      y + 134,
      xp(data.level.currentXp),
      numericSize(xp(data.level.currentXp), 31),
      ink,
      700,
    );
  svg +=
    endText(820, y + 96, copy.remainingXp, 16, muted) +
    endText(
      820,
      y + 133,
      xp(data.level.remainingXp),
      numericSize(xp(data.level.remainingXp), 23),
      palette.text,
      700,
    );
  svg += rect(
    80,
    y + 152,
    740,
    21,
    '#060a12',
    palette.line,
    palette.style === 'arcane' ? 10 : 0,
  );
  if (data.level.progress > 0)
    svg += rect(
      84,
      y + 156,
      Math.max(
        1,
        Math.min(data.level.completed ? 732 : 730, 732 * data.level.progress),
      ),
      13,
      'url(#bar)',
      'none',
      palette.style === 'arcane' ? 7 : 0,
    );
  for (let i = 1; i < 12; i++)
    svg +=
      palette.style === 'crimson' && !data.admin
        ? `<path d="M${84 + i * 61} ${y + 156}l-6 13" stroke="#060a12" stroke-width="3"/>`
        : rect(84 + i * 61 - 3, y + 156, 3, 13, '#060a12', 'none', 0);
  const percent = data.level.completed
    ? 100
    : Math.floor(data.level.progress * 10000) / 100;
  const gaugeMeta = data.level.completed
    ? copy.completed
    : `Lv.${number(data.level.currentLevel)} → Lv.${number(data.level.targetLevel)}${data.level.progressXp === undefined ? '' : ` · ${number(data.level.progressXp)} / ${xp(data.level.spanXp)}`}`;
  svg +=
    text(80, y + 197, gaugeMeta, 15, muted) +
    endText(820, y + 197, `${number(percent)}%`, 16, palette.text, 700);
  tipLines.forEach((line, index) => {
    svg += text(80, y + 225 + index * 26, line, 17, muted, 400);
  });
  y += 232 + tipHeight;
  svg += rect(58, y, 784, 78, palette.panel, palette.line, radius);
  svg +=
    text(80, y + 48, copy.rank, 18, ink) +
    endText(820, y + 53, rank(data.profile.rank), 35, palette.text, 700);
  y += 105;
  const activity = (title, messages, voiceMs, ranks = null) => {
    let result = section(ranks ? '03' : '02', title);
    const tileHeight = ranks ? 137 : 109;
    for (const [x, label, value, voice, ownRank] of [
      [58, copy.messages, number(messages), false, ranks?.messageRank],
      [458, copy.voice, voiceTime(voiceMs), true, ranks?.voiceRank],
    ]) {
      result += rect(
        x,
        y,
        384,
        tileHeight,
        palette.panel,
        palette.line,
        radius,
      );
      result +=
        text(x + 21, y + 33, label, 17, muted) +
        glyph(x + 339, y + 17, voice, palette.text);
      result += text(x + 21, y + 75, value, numericSize(value, 29), ink, 700);
      if (ranks)
        result += text(
          x + 21,
          y + 112,
          `${voice ? copy.voiceRank : copy.messageRank}  ${rank(ownRank)}`,
          16,
          palette.text,
        );
    }
    y += tileHeight + 26;
    return result;
  };
  svg += activity(copy.lifetime, data.profile.messages, data.profile.voiceMs);
  svg += activity(
    copy.period(data.days),
    data.activity.messages,
    data.activity.voiceMs,
    data.activity,
  );
  svg += section(
    '04',
    data.gamesDays == null
      ? copy.games
      : XP_KO.gameRecordsPeriodLabel(data.gamesDays),
  );
  svg += rect(58, y, 784, 184, palette.panel, palette.line, radius);
  svg += `<path d="M450 ${y}v184M58 ${y + 92}H842" stroke="${palette.line}"/>`;
  const game = data.games;
  for (const [x, row, label, value, color] of [
    [58, 0, copy.rounds, number(game.roundCount), ink],
    [450, 0, copy.wagered, xp(game.wageredXp), ink],
    [
      58,
      92,
      copy.net,
      signed(game.netXp, ' xp'),
      game.netXp >= 0 ? '#91e7bf' : '#ff999f',
    ],
    [
      450,
      92,
      copy.rate,
      signed(game.profitRate, '%', 2),
      game.profitRate >= 0 ? '#91e7bf' : '#ff999f',
    ],
  ])
    svg +=
      text(x + 21, y + row + 30, label, 16, muted) +
      text(x + 21, y + row + 69, value, numericSize(value, 29), color, 700);
  y += 212;
  svg += `<path d="M58 ${y}H842" stroke="${palette.line}"/><circle cx="64" cy="${y + 25}" r="3" fill="${palette.text}"/>`;
  svg +=
    text(77, y + 31, copy.displayTime, 14, muted) +
    endText(842, y + 31, copy.timestamp(data.renderedAt), 14, muted);
  svg += endText(842, height - 42, copy.footer, 12, muted);
  return svg + '</svg>';
}
