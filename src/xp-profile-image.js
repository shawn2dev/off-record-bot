import { XP_KO } from './xp-locale-ko.js';
import {
  PROFILE_TIERS,
  profileTierFrame,
  profileTierHeader,
  profileTierLight,
} from './xp-profile-tier.js';

const copy = XP_KO.profileCard;
const segmenter = new Intl.Segmenter('ko', { granularity: 'grapheme' });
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
const xp = (value) => `${number(value)} XP`;
const numericSize = (value, size, width = 340) =>
  Math.min(
    size,
    width /
      [...segmenter.segment(String(value))].reduce(
        (sum, { segment }) => sum + unitWidth(segment),
        0,
      ),
  );

function genderBadge(gender, y) {
  const styles = {
    [copy.male]: {
      width: 68,
      textX: 787,
      fill: '#172a3d',
      stroke: '#527b9e',
      color: '#b8dbfb',
    },
    [copy.female]: {
      width: 69,
      textX: 787,
      fill: '#30212f',
      stroke: '#956781',
      color: '#f0bfd7',
    },
    [copy.unknownGender]: {
      width: 87,
      textX: 768,
      fill: '#222735',
      stroke: '#586477',
      color: '#cad2df',
    },
  };
  if (!Object.hasOwn(styles, gender))
    throw new RangeError('Unknown profile gender.');
  const style = styles[gender];
  return `<g data-profile-gender="${escape(gender)}">${rect(842 - style.width, y + 58, style.width, 51, style.fill, style.stroke, 8)}<text x="${style.textX}" y="${y + 92}" font-family="Noto Sans KR" font-size="22" font-weight="600" fill="${style.color}">${escape(gender)}</text></g>`;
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
  const tier = PROFILE_TIERS.findIndex(
    ({ id }) => id === (data.tier ?? (data.admin ? 'god' : 'common')),
  );
  if (tier < 0) throw new RangeError('Unknown profile tier.');
  const palette = {
    ...profilePalette(data.representative?.color || PROFILE_TIERS[tier].color),
    style: profilePalette(PROFILE_TIERS[tier].color).style,
  };
  const radius =
    palette.style === 'arcane' ? 11 : palette.style === 'crimson' ? 2 : 6;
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
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="900" height="${height}" viewBox="0 0 900 ${height}" font-family="Noto Sans KR, Noto Sans Math, Noto Sans Symbols, Noto Sans Symbols 2, Noto Emoji, Noto Sans, Noto Serif Tibetan, Noto Sans Egyptian Hieroglyphs, Noto Sans Sinhala, Noto Sans Arabic, Noto Sans Canadian Aboriginal, Noto Sans Vai">
    ${rect(0, 0, 900, height, '#030911', 'none', 0)}
    ${profileTierFrame(tier, palette, height)}
    ${profileTierHeader(tier)}
  `;
  let y = 210;
  const avatarY = y + 8;
  svg += `<defs><clipPath id="avatar"><rect x="60" y="${avatarY + 2}" width="150" height="150" rx="${palette.style === 'arcane' ? 75 : 24}"/></clipPath></defs>`;
  svg += rect(
    58,
    avatarY,
    154,
    154,
    palette.panel,
    palette.line,
    palette.style === 'arcane' ? 77 : 26,
  );
  if (avatar)
    svg += `<image x="60" y="${avatarY + 2}" width="150" height="150" clip-path="url(#avatar)" xlink:href="data:image/png;base64,${avatar.toString('base64')}"/>`;
  else
    svg += `<path d="M135 ${avatarY + 35}l12 30 30 12-30 12-12 30-12-30-30-12 30-12Z" fill="${palette.text}"/>`;
  svg += text(232, y + 59, copy.nickname, 16, muted);
  names.forEach((name, index) => {
    svg += text(232, y + 96 + index * 34, name, 30, ink, 700);
  });
  svg += genderBadge(data.gender, y);
  y += identityHeight + 16;
  svg += rect(58, y, 784, featuredHeight, 'url(#featured)', 'none', radius);
  svg += `<path d="M59 ${y}v${featuredHeight}" stroke="${palette.text}" stroke-width="3"/>`;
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
  const section = (label) => {
    const value =
      text(58, y + 20, label, 20, ink, 700) +
      `<path d="M${58 + Math.min(450, [...label].length * 21)} ${y + 15}H842" stroke="${palette.line}"/>`;
    y += 38;
    return value;
  };
  svg += section(copy.level);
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
      palette.style === 'crimson'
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
  svg += `<path d="M450 ${y + 14}v50" stroke="${palette.line}"/>`;
  const serverRank = rank(data.profile.rank);
  const giftedXp = `${number(data.giftedXp)}${XP_KO.xpUnit}`;
  svg +=
    text(80, y + 48, copy.giftedXp, 18, ink) +
    endText(
      428,
      y + 48,
      giftedXp,
      numericSize(giftedXp, 18, 200),
      palette.text,
      700,
    ) +
    text(472, y + 48, copy.rank, 18, ink) +
    endText(
      820,
      y + 53,
      serverRank,
      numericSize(serverRank, 35, 230),
      palette.text,
      700,
    );
  y += 105;
  const activity = (title, messages, voiceMs, ranks = null) => {
    let result = section(title);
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
      signed(game.netXp, ' XP'),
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
    text(tier >= 4 ? 102 : 77, y + 31, copy.displayTime, 14, muted) +
    endText(842, y + 31, copy.timestamp(data.renderedAt), 14, muted);
  svg += endText(tier >= 4 ? 793 : 842, height - 42, copy.footer, 12, muted);
  return svg + profileTierLight(tier, height, true) + '</svg>';
}
