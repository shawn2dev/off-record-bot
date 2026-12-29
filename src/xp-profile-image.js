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

function genderBadge(gender) {
  const styles = {
    [copy.male]: {
      width: 57,
      fill: '#172a3d',
      stroke: '#527b9e',
      color: '#b8dbfb',
    },
    [copy.female]: {
      width: 57,
      fill: '#30212f',
      stroke: '#956781',
      color: '#f0bfd7',
    },
    [copy.unknownGender]: {
      width: 72,
      fill: '#222735',
      stroke: '#586477',
      color: '#cad2df',
    },
  };
  if (!Object.hasOwn(styles, gender))
    throw new RangeError('Unknown profile gender.');
  const style = styles[gender];
  return `<g data-profile-gender="${escape(gender)}">${rect(485, 107, style.width, 32, style.fill, style.stroke, 7)}<text x="${485 + style.width / 2}" y="130" text-anchor="middle" font-family="Noto Sans KR" font-size="19" font-weight="600" fill="${style.color}">${escape(gender)}</text></g>`;
}

function fittedGroup(
  x,
  y,
  width,
  height,
  contentWidth,
  contentHeight,
  content,
) {
  const scale = Math.min(1, width / contentWidth, height / contentHeight);
  return `<g transform="translate(${x} ${y}) scale(${scale})">${content}</g>`;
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
  const panel = (x, y, width, height) =>
    rect(x, y, width, height, palette.panel, palette.line, radius);
  const divider = (x1, y1, x2, y2) =>
    `<path d="M${x1} ${y1}L${x2} ${y2}" stroke="${palette.line}"/>`;
  const names = wrap(data.displayName, 10);
  const role = data.representative;
  const hasIcon = Boolean(icon || role?.unicodeEmoji);
  const roleLines = wrap(role?.name ?? copy.noHiddenRole, hasIcon ? 13 : 14);
  const frameScale = 1040 / 900;
  const frameHeight = 700 / frameScale;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1040" height="700" viewBox="0 0 1040 700" font-family="Noto Sans KR, Noto Sans Math, Noto Sans Symbols, Noto Sans Symbols 2, Noto Emoji, Noto Sans, Noto Serif Tibetan, Noto Sans Egyptian Hieroglyphs, Noto Sans Sinhala, Noto Sans Arabic, Noto Sans Canadian Aboriginal, Noto Sans Vai">
    ${rect(0, 0, 1040, 700, '#030911', 'none', 0)}
    <g transform="scale(${frameScale})">${profileTierFrame(tier, palette, frameHeight)}</g>
    ${profileTierHeader(tier)}
  `;
  svg += '<g transform="translate(0 16)">';
  svg += `<defs><clipPath id="avatar"><rect x="48" y="88" width="78" height="78" rx="${palette.style === 'arcane' ? 39 : 12}"/></clipPath></defs>`;
  svg += rect(
    47,
    87,
    80,
    80,
    palette.panel,
    palette.line,
    palette.style === 'arcane' ? 40 : 13,
  );
  if (avatar)
    svg += `<image x="48" y="88" width="78" height="78" clip-path="url(#avatar)" xlink:href="data:image/png;base64,${avatar.toString('base64')}"/>`;
  else
    svg += `<path d="M87 102l7 18 18 7-18 7-7 18-7-18-18-7 18-7Z" fill="${palette.text}"/>`;
  let identity = text(0, 17, copy.nickname, 16, muted);
  names.forEach((name, index) => {
    identity += text(0, 48 + index * 34, name, 31, ink, 700);
  });
  const roleY = 76 + (names.length - 1) * 34;
  if (icon)
    identity += `<image x="0" y="${roleY - 21}" width="24" height="24" xlink:href="data:image/png;base64,${icon.toString('base64')}"/>`;
  else if (role?.unicodeEmoji)
    identity += `<text x="0" y="${roleY}" fill="${palette.text}" font-family="Noto Emoji" font-size="21">${escape(role.unicodeEmoji)}</text>`;
  roleLines.forEach((line, index) => {
    identity += text(
      hasIcon ? 30 : 0,
      roleY + index * 26,
      line,
      21,
      palette.text,
      700,
    );
  });
  svg += `<g data-profile-identity="">${fittedGroup(145, 88, 330, 84, 330, roleY + (roleLines.length - 1) * 26 + 8, identity)}</g>`;
  svg += genderBadge(data.gender);
  svg += divider(605, 92, 605, 172);
  const columns = Math.max(
    1,
    Math.ceil(Math.sqrt(data.hiddenRoles.length / 3)),
  );
  const rows = Math.ceil(data.hiddenRoles.length / columns);
  let roles = text(0, 14, copy.hiddenRoles, 16, muted);
  if (!data.hiddenRoles.length)
    roles += text(0, 37, copy.noHiddenRole, 18, muted);
  data.hiddenRoles.forEach((entry, index) => {
    roles += text(
      (index % columns) * 340,
      37 + Math.floor(index / columns) * 23,
      `· ${fit(entry.name, 18)}`,
      18,
      index === 0 ? palette.text : ink,
    );
  });
  svg += `<g data-profile-hidden-roles="">${fittedGroup(629, 88, 359, 88, columns * 340, 23 + Math.max(1, rows) * 23, roles)}</g>`;
  svg += '</g><g transform="translate(0 14)">';
  svg += panel(40, 184, 960, 118);
  const currentLevel = `Lv.${number(data.level.currentLevel)}`;
  svg +=
    text(60, 211, copy.level, 18, muted) +
    text(60, 254, currentLevel, numericSize(currentLevel, 38, 155), ink, 700) +
    text(235, 213, copy.currentXp, 17, muted) +
    text(
      235,
      250,
      xp(data.level.currentXp),
      numericSize(xp(data.level.currentXp), 27, 250),
      ink,
      700,
    );
  const remaining = `${copy.remainingXp}  ${xp(data.level.remainingXp)}`;
  svg +=
    endText(980, 211, copy.targetLevel(data.level.targetLevel), 19, ink, 700) +
    endText(
      980,
      248,
      remaining,
      numericSize(remaining, 19, 468),
      palette.text,
      700,
    );
  svg += rect(60, 267, 920, 12, '#060a12', palette.line, radius);
  if (data.level.progress > 0)
    svg += rect(
      63,
      270,
      Math.max(
        1,
        Math.min(data.level.completed ? 914 : 912, 914 * data.level.progress),
      ),
      6,
      'url(#bar)',
      'none',
      radius,
    );
  const percent = data.level.completed
    ? 100
    : Math.floor(data.level.progress * 10000) / 100;
  const gaugeMeta = data.level.completed
    ? copy.completed
    : `Lv.${number(data.level.currentLevel)} → Lv.${number(data.level.targetLevel)}${data.level.progressXp === undefined ? '' : ` · ${number(data.level.progressXp)} / ${xp(data.level.spanXp)}`}`;
  svg +=
    text(60, 294, gaugeMeta, numericSize(gaugeMeta, 15, 820), muted) +
    endText(980, 294, `${number(percent)}%`, 15, palette.text, 700);
  svg += '</g><g transform="translate(0 10)">';
  svg += panel(40, 318, 960, 42);
  svg += divider(520, 327, 520, 355);
  const serverRank = rank(data.profile.rank);
  const giftedXp = `${number(data.giftedXp)}${XP_KO.xpUnit}`;
  svg +=
    text(60, 348, copy.giftedXp, 18, ink) +
    endText(
      496,
      349,
      giftedXp,
      numericSize(giftedXp, 23, 280),
      palette.text,
      700,
    ) +
    text(544, 348, copy.rank, 18, ink) +
    endText(
      979,
      351,
      serverRank,
      numericSize(serverRank, 27, 280),
      palette.text,
      700,
    );
  svg += '</g><g transform="translate(0 4)">';
  svg +=
    text(42, 396, copy.lifetime, 20, ink, 700) +
    text(245, 396, `· ${copy.period(data.days)}`, 18, muted) +
    text(
      542,
      396,
      data.gamesDays == null
        ? copy.games
        : XP_KO.gameRecordsPeriodLabel(data.gamesDays),
      20,
      ink,
      700,
    );
  svg += panel(40, 408, 480, 138);
  svg +=
    text(188, 435, copy.messages, 17, muted) +
    text(341, 435, copy.voice, 17, muted) +
    divider(55, 447, 505, 447) +
    divider(55, 492, 505, 492) +
    text(60, 480, copy.lifetimeRow, 18, muted) +
    text(60, 523, copy.periodRow(data.days), 18, muted);
  for (const [x, overall, recent, ownRank] of [
    [
      188,
      number(data.profile.messages),
      number(data.activity.messages),
      data.activity.messageRank,
    ],
    [
      341,
      voiceTime(data.profile.voiceMs),
      voiceTime(data.activity.voiceMs),
      data.activity.voiceRank,
    ],
  ])
    svg +=
      text(x, 480, overall, numericSize(overall, 24, 150), ink, 700) +
      text(x, 514, recent, numericSize(recent, 23, 150), ink, 700) +
      text(
        x,
        536,
        `${copy.rank} ${rank(ownRank)}`,
        numericSize(`${copy.rank} ${rank(ownRank)}`, 16, 150),
        palette.text,
      );

  svg += panel(538, 408, 462, 138);
  svg += divider(769, 408, 769, 546) + divider(538, 481, 1000, 481);
  const game = data.games;
  for (const [x, row, label, value, color] of [
    [558, 433, copy.rounds, number(game.roundCount), ink],
    [789, 433, copy.wagered, xp(game.wageredXp), ink],
    [
      558,
      507,
      copy.net,
      signed(game.netXp, ' XP'),
      game.netXp >= 0 ? '#91e7bf' : '#ff999f',
    ],
    [
      789,
      507,
      copy.rate,
      signed(game.profitRate, '%', 2),
      game.profitRate >= 0 ? '#91e7bf' : '#ff999f',
    ],
  ])
    svg +=
      text(x, row, label, 17, muted) +
      text(x, row + 31, value, numericSize(value, 24, 191), color, 700);

  svg += '</g>';
  if (data.tip) {
    let tipSize = 16.5;
    let tipLines = wrap(data.tip, 924 / tipSize);
    while ((tipLines.length * tipSize * 19) / 16.5 > 66) {
      tipSize *= 0.95;
      tipLines = wrap(data.tip, 924 / tipSize);
    }
    const tipLineHeight = (tipSize * 19) / 16.5;
    const tips = tipLines
      .map((line, index) =>
        text(
          0,
          tipSize * 0.8 + index * tipLineHeight,
          line,
          tipSize,
          muted,
          400,
        ),
      )
      .join('');
    svg += panel(40, 560, 960, 78);
    svg += `<g data-profile-tips="">${fittedGroup(58, 568, 924, 66, 924, tipLines.length * tipLineHeight, tips)}</g>`;
  }
  svg +=
    text(
      150,
      658,
      `${copy.displayTime} · ${copy.timestamp(data.renderedAt)}`,
      13,
      muted,
    ) + endText(890, 658, copy.footer, 13, muted);
  return (
    svg +
    `<g transform="scale(${frameScale})">${profileTierLight(tier, frameHeight, true)}</g></svg>`
  );
}
