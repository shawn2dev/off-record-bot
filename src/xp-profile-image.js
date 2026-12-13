import { XP_KO } from './xp-locale-ko.js';

const copy = XP_KO.profileCard;
const segmenter = new Intl.Segmenter('ko', { granularity: 'grapheme' });
const frames = new Map();
const ink = '#f3f5ff';
const muted = '#b6bfd4';
const background = '#101523';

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
  let text = [...accent];
  while (contrastRatio(text, [27, 37, 56]) < 4.5)
    text = text.map((value) => value + (255 - value) * 0.1);
  const badgeInk =
    contrastRatio(accent, [0, 0, 0]) >= contrastRatio(accent, [255, 255, 255])
      ? '#000000'
      : '#ffffff';
  return { accent: hex(accent), text: hex(text), badgeInk };
}

function fit(value, units) {
  const segments = [...segmenter.segment(String(value))].map(
    (item) => item.segment,
  );
  let width = 0;
  let result = '';
  for (const segment of segments) {
    width += /^[\u0020-\u007e]+$/.test(segment) ? 0.6 : 1;
    if (width > units) return `${result}…`;
    result += segment;
  }
  return result;
}

function wrap(value, units) {
  const lines = [''];
  let width = 0;
  for (const { segment } of segmenter.segment(value)) {
    const size = /^[\u0020-\u007e]+$/.test(segment) ? 0.6 : 1;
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

const text = (x, y, value, size = 24, color = ink, weight = 500) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}">${escape(value)}</text>`;
const rect = (x, y, width, height, fill, stroke = 'none', radius = 14) =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}" stroke="${stroke}"/>`;
const number = (value) => XP_KO.numberValue(value);
const rank = (value) =>
  value === null ? XP_KO.unranked : XP_KO.rankValue(value);
const xp = (value) => `${number(value)} xp`;

function frame(palette, admin, height) {
  const key = `${palette.accent}:${admin}:${height}`;
  if (frames.has(key)) return frames.get(key);
  const edge = admin ? '#ffd979' : palette.accent;
  let result = `
    <defs>
      <linearGradient id="surface" x2="0.85" y2="1">
        <stop stop-color="#1a2036"/><stop offset="1" stop-color="#070b14"/>
      </linearGradient>
      <linearGradient id="bar">
        <stop stop-color="${palette.accent}"/><stop offset="1" stop-color="${palette.text}"/>
      </linearGradient>
    </defs>
    ${rect(18, 18, 864, height - 36, 'url(#surface)', edge, 25)}
    ${rect(29, 29, 842, height - 58, 'none', admin ? '#b98736' : '#28384d', 20)}
    ${rect(38, 38, 824, height - 76, 'none', '#344258', 16)}
  `;
  for (const [x, y, sx, sy] of [
    [43, 43, 1, 1],
    [857, 43, -1, 1],
    [43, height - 43, 1, -1],
    [857, height - 43, -1, -1],
  ]) {
    result += `<path d="M${x},${y + sy * 57} V${y} H${x + sx * 57}" fill="none" stroke="${edge}" stroke-width="${admin ? 6 : 4}"/>`;
    if (admin)
      result += `<path d="M${x},${y} l${sx * 21},${sy * 10} l${-sx * 10},${sy * 12} Z" fill="${edge}"/>`;
  }
  if (admin) {
    result += `<path d="M354,47 L420,65 L450,39 L480,65 L546,47 L498,82 H402 Z" fill="#ffd979" stroke="#fff0b0" stroke-width="2"/>`;
    for (let y = 170; y < height - 100; y += 115)
      for (const x of [29, 871])
        result += `<path d="M${x},${y - 11} l7,11 l-7,11 l-7,-11 Z" fill="#ffd979"/>`;
    for (let i = 0; i < 38; i += 1)
      result += `<circle cx="${55 + ((i * 137) % 790)}" cy="${70 + ((i * 211) % (height - 150))}" r="${i % 3 === 0 ? 2 : 1}" fill="#ffdf8e" opacity=".45"/>`;
  }
  if (frames.size >= 32) frames.delete(frames.keys().next().value);
  frames.set(key, result);
  return result;
}

export function profileSvg(data, icon = null) {
  const palette = profilePalette(data.representative?.color ?? 0);
  const roleRows = Math.max(1, Math.ceil(data.hiddenRoles.length / 3));
  const roleHeight = 84 + roleRows * 42;
  const tipLines = data.tip ? wrap(data.tip, 35) : [];
  const tipHeight = tipLines.length ? 24 + tipLines.length * 28 : 0;
  const height = 1370 + roleHeight + tipHeight;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="900" height="${height}" viewBox="0 0 900 ${height}" font-family="Noto Sans KR">
    ${frame(palette, data.admin, height)}
    <circle cx="91" cy="114" r="7" fill="#ff6978"/>
    ${text(111, 126, copy.title, 42, ink, 800)}
    ${text(82, 169, copy.subtitle, 25, muted)}
    ${data.admin ? rect(686, 97, 128, 43, '#ffd979') + text(711, 127, copy.admin, 25, '#161323', 800) : ''}
    ${rect(72, 198, 756, 165, background, '#334057')}
    ${text(95, 248, fit(data.displayName, 22), 38, ink, 800)}
    ${text(95, 283, data.gender, 23, muted)}
  `;
  const role = data.representative;
  const hasIcon = Boolean(icon || role?.unicodeEmoji);
  if (icon)
    svg += `<image x="96" y="307" width="31" height="31" xlink:href="data:image/png;base64,${icon.toString('base64')}"/>`;
  else if (role?.unicodeEmoji)
    svg += `<text x="96" y="333" fill="${palette.text}" font-family="Noto Emoji" font-size="31">${escape(role.unicodeEmoji)}</text>`;
  svg += text(
    hasIcon ? 140 : 95,
    331,
    fit(role?.name ?? copy.noHiddenRole, hasIcon ? 34 : 36),
    24,
    palette.text,
    700,
  );
  let y = 379;
  svg += rect(72, y, 756, roleHeight, background, '#334057');
  svg += text(95, y + 36, copy.hiddenRoles, 24, muted);
  if (!data.hiddenRoles.length)
    svg += text(95, y + 83, copy.noHiddenRole, 22, muted);
  data.hiddenRoles.forEach((entry, index) => {
    const x = 95 + (index % 3) * 240;
    const rowY = y + 58 + Math.floor(index / 3) * 42;
    const colors = profilePalette(entry.color);
    svg += rect(x, rowY, 229, 34, '#1b2538');
    svg += `<circle cx="${x + 13}" cy="${rowY + 17}" r="4" fill="${colors.accent}"/>`;
    svg += text(x + 25, rowY + 24, fit(entry.name, 10.5), 19, colors.text);
  });
  y += roleHeight + 17;
  svg += rect(72, y, 756, 223 + tipHeight, background, '#334057');
  svg += text(95, y + 38, copy.level, 24, muted);
  svg += text(
    95,
    y + 83,
    `Lv.${number(data.level.currentLevel)}`,
    34,
    ink,
    800,
  );
  svg += `<text x="802" y="${y + 83}" text-anchor="end" fill="${palette.text}" font-size="31" font-weight="800">Lv.${number(data.level.targetLevel)}</text>`;
  svg += rect(95, y + 104, 709, 22, '#273146', 'none', 10);
  if (data.level.progress > 0)
    svg += rect(
      95,
      y + 104,
      Math.max(1, 709 * data.level.progress),
      22,
      'url(#bar)',
      'none',
      10,
    );
  const percent = data.level.completed
    ? '100'
    : number(Math.floor(data.level.progress * 1000) / 10);
  svg += text(
    95,
    y + 160,
    `${copy.currentXp}   ${xp(data.level.currentXp)}`,
    24,
  );
  svg += text(
    95,
    y + 199,
    `${copy.remainingXp}   ${xp(data.level.remainingXp)}`,
    22,
    muted,
  );
  svg += `<text x="804" y="${y + 160}" text-anchor="end" fill="${palette.text}" font-size="23">${percent}%</text>`;
  tipLines.forEach((line, index) => {
    svg += text(95, y + 238 + index * 28, line, 20, muted, 400);
  });
  y += 241 + tipHeight;
  svg += rect(72, y, 756, 88, palette.accent);
  svg += text(95, y + 34, copy.rank, 23, palette.badgeInk);
  svg += text(95, y + 69, rank(data.profile.rank), 31, palette.badgeInk, 800);
  y += 106;
  const activity = (title, messages, voiceMs, ranks = null) => {
    const boxHeight = ranks ? 159 : 131;
    let result = rect(72, y, 756, boxHeight, background, '#334057');
    result += text(95, y + 36, title, 25, palette.text, 700);
    result += text(95, y + 73, copy.messages, 21, muted);
    result += text(458, y + 73, copy.voice, 21, muted);
    result += text(95, y + 111, number(messages), 29, ink, 700);
    result += text(458, y + 111, XP_KO.voiceTime(voiceMs), 27, ink, 700);
    if (ranks) {
      result += text(95, y + 142, rank(ranks.messageRank), 21, muted);
      result += text(458, y + 142, rank(ranks.voiceRank), 21, muted);
    }
    y += boxHeight + 17;
    return result;
  };
  svg += activity(copy.lifetime, data.profile.messages, data.profile.voiceMs);
  svg += activity(
    copy.period(data.days),
    data.activity.messages,
    data.activity.voiceMs,
    data.activity,
  );
  const game = data.games;
  svg += rect(72, y, 756, 193, background, '#334057');
  svg += text(95, y + 36, copy.games, 25, palette.text, 700);
  svg += text(95, y + 74, copy.rounds, 20, muted);
  svg += text(458, y + 74, copy.wagered, 20, muted);
  svg += text(95, y + 109, number(game.roundCount), 27, ink, 700);
  svg += text(458, y + 109, xp(game.wageredXp), 27, ink, 700);
  svg += text(95, y + 143, copy.net, 20, muted);
  svg += text(458, y + 143, copy.rate, 20, muted);
  svg += text(95, y + 177, xp(game.netXp), 27, ink, 700);
  svg += text(
    458,
    y + 177,
    `${number(game.profitRate, { maximumFractionDigits: 1 })}%`,
    27,
    ink,
    700,
  );
  svg += text(95, height - 72, copy.periodHelp, 20, muted);
  svg += `<text x="805" y="${height - 72}" text-anchor="end" fill="${muted}" font-size="19" letter-spacing="2">${copy.footer}</text></svg>`;
  return svg;
}
