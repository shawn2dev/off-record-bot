import { readFileSync } from 'node:fs';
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
const fontMetrics = JSON.parse(
  readFileSync(
    new URL('../assets/profile/text-widths.json', import.meta.url),
    'utf8',
  ),
);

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

function glyphWidth(code) {
  let low = 0;
  let high = fontMetrics.ranges.length - 1;
  while (low <= high) {
    const index = (low + high) >>> 1;
    const [start, end, advance] = fontMetrics.ranges[index];
    if (code < start) high = index - 1;
    else if (code > end) low = index + 1;
    else return advance / 1000000;
  }
  return 1;
}

function unitWidth(segment) {
  const widths = [...segment.normalize('NFC')].map((character) =>
    /\p{Default_Ignorable_Code_Point}/u.test(character)
      ? 0
      : glyphWidth(character.codePointAt(0)),
  );
  if (
    segment.includes('\u200d') ||
    /\p{Emoji_Modifier}|\u20e3|^\p{Regional_Indicator}{2}$/u.test(segment)
  )
    return Math.max(glyphWidth(0x1f600), ...widths);
  return widths.reduce((sum, width) => sum + width, 0);
}

function wrap(segments, units) {
  const lines = [''];
  let width = 0;
  for (const { segment, size } of segments) {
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

function wrappedLayout(value, width, height, maximumSize, leading = 1.15) {
  const segments = [...segmenter.segment(value)].map(({ segment }) => ({
    segment,
    size: unitWidth(segment),
  }));
  return fitLayout(
    (size) => {
      const lines = wrap(segments, width / size);
      return {
        lines,
        size,
        lineHeight: size * leading,
        height: lines.length * size * leading,
      };
    },
    height,
    maximumSize,
  );
}

function fitLayout(layout, height, maximumSize) {
  const maximum = layout(maximumSize);
  if (maximum.height <= height) return maximum;
  let low = 0;
  let high = maximumSize;
  let best;
  for (let index = 0; index < 16; index++) {
    const candidate = layout((low + high) / 2);
    if (candidate.height <= height) {
      low = candidate.size;
      best = candidate;
    } else high = candidate.size;
  }
  if (!best) throw new RangeError('Profile text cannot fit its region.');
  return best;
}

function hiddenRoleLayout(entries) {
  const width = 524;
  const items = entries.map((entry) => {
    const value = `· ${entry.name.replaceAll('\n', ' ')}`;
    return {
      value,
      units: [...segmenter.segment(value)].reduce(
        (sum, { segment }) => sum + unitWidth(segment),
        0,
      ),
      color: entry.color ? profilePalette(entry.color).text : ink,
    };
  });
  const layout = fitLayout(
    (size) => {
      const rows = [];
      for (const item of items) {
        const itemSize = Math.min(size, width / item.units);
        const itemWidth = item.units * itemSize;
        let row = rows.at(-1);
        const gap = row?.items.length ? size * 0.6 : 0;
        if (!row || row.width + gap + itemWidth > width + 0.001) {
          row = { items: [], width: 0, size: 0 };
          rows.push(row);
        }
        const x = row.width + (row.items.length ? gap : 0);
        row.items.push({ ...item, x, size: itemSize });
        row.width = x + itemWidth;
        row.size = Math.max(row.size, itemSize);
      }
      let height = 0;
      for (const [index, row] of rows.entries()) {
        const extra =
          index < rows.length - 1 && row.items.length > 1
            ? (width - row.width) / (row.items.length - 1)
            : 0;
        row.items.forEach((item, index) => {
          item.x += extra * index;
          item.y = height + row.size * 0.8;
        });
        height += row.size * 1.2;
      }
      return { rows, height, size };
    },
    94,
    20,
  );
  const gap =
    layout.rows.length > 1
      ? (94 - layout.height) / (layout.rows.length - 1)
      : 0;
  layout.rows.forEach((row, index) => {
    for (const item of row.items) item.y += gap * index;
  });
  return layout;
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
  return `<g data-profile-gender="${escape(gender)}">${rect(184, 176, style.width, 32, style.fill, style.stroke, 7)}<text x="${184 + style.width / 2}" y="199" text-anchor="middle" font-family="Noto Sans KR" font-size="19" font-weight="600" fill="${style.color}">${escape(gender)}</text></g>`;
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
  const role = data.representative;
  const hasIcon = Boolean(icon || role?.unicodeEmoji);
  const frameScale = 1040 / 900;
  const frameWidth = 1200 / frameScale;
  const frameHeight = 700 / frameScale;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="700" viewBox="0 0 1200 700" font-family="${fontMetrics.families.join(', ')}">
    ${rect(0, 0, 1200, 700, '#030911', 'none', 0)}
    <g transform="scale(${frameScale})">${profileTierFrame(tier, palette, frameHeight, frameWidth)}</g>
    ${profileTierHeader(tier, 1200)}
  `;
  svg += '<g transform="translate(0 16)">';
  svg += `<defs><clipPath id="avatar"><rect x="48" y="92" width="112" height="112" rx="${palette.style === 'arcane' ? 56 : 16}"/></clipPath></defs>`;
  svg += rect(
    47,
    91,
    114,
    114,
    palette.panel,
    palette.line,
    palette.style === 'arcane' ? 57 : 17,
  );
  if (avatar)
    svg += `<image x="48" y="92" width="112" height="112" clip-path="url(#avatar)" xlink:href="data:image/png;base64,${avatar.toString('base64')}"/>`;
  else
    svg += `<path d="M104 112l10 26 26 10-26 10-10 26-10-26-26-10 26-10Z" fill="${palette.text}"/>`;
  const nameLayout = wrappedLayout(data.displayName, 392, 36, 30);
  let identity = text(0, 12, copy.nickname, 16, muted);
  nameLayout.lines.forEach((name, index) => {
    identity += text(
      0,
      17 + nameLayout.size * 0.8 + index * nameLayout.lineHeight,
      name,
      nameLayout.size,
      ink,
      700,
    );
  });
  const roleY = 56;
  const roleName = (role?.name ?? copy.noHiddenRole).replaceAll('\n', ' ');
  const roleSize = numericSize(roleName, 22, hasIcon ? 362 : 392);
  if (icon)
    identity += `<image x="0" y="${roleY}" width="24" height="24" xlink:href="data:image/png;base64,${icon.toString('base64')}"/>`;
  else if (role?.unicodeEmoji)
    identity += `<text x="0" y="${roleY + 19}" fill="${palette.text}" font-family="Noto Emoji" font-size="21">${escape(role.unicodeEmoji)}</text>`;
  identity += text(
    hasIcon ? 30 : 0,
    roleY + 12 + roleSize * 0.25,
    roleName,
    roleSize,
    palette.text,
    700,
  );
  svg += `<g data-profile-identity="" transform="translate(184 88)">${identity}</g>`;
  svg += genderBadge(data.gender);
  svg += divider(600, 92, 600, 208);
  let roles = text(0, 14, copy.hiddenRoles, 16, muted);
  if (!data.hiddenRoles.length)
    roles += text(0, 37, copy.noHiddenRole, 18, muted);
  else {
    for (const row of hiddenRoleLayout(data.hiddenRoles).rows)
      for (const item of row.items)
        roles += text(item.x, 26 + item.y, item.value, item.size, item.color);
  }
  svg += `<g data-profile-hidden-roles="" transform="translate(624 88)">${roles}</g>`;
  svg += '</g><g transform="translate(0 60)">';
  svg += panel(40, 184, 1120, 84);
  const currentLevel = `Lv.${number(data.level.currentLevel)}`;
  svg +=
    text(60, 207, copy.level, 16, muted) +
    text(60, 238, currentLevel, numericSize(currentLevel, 32, 155), ink, 700) +
    text(235, 207, copy.currentXp, 16, muted) +
    text(
      235,
      238,
      xp(data.level.currentXp),
      numericSize(xp(data.level.currentXp), 27, 250),
      ink,
      700,
    );
  const remaining = `${copy.remainingXp}  ${xp(data.level.remainingXp)}`;
  svg +=
    endText(1140, 207, copy.targetLevel(data.level.targetLevel), 17, ink, 700) +
    endText(
      1140,
      238,
      remaining,
      numericSize(remaining, 18, 628),
      palette.text,
      700,
    );
  svg += rect(440, 248, 620, 10, '#060a12', palette.line, radius);
  if (data.level.progress > 0)
    svg += rect(
      443,
      251,
      Math.max(
        1,
        Math.min(data.level.completed ? 614 : 612, 614 * data.level.progress),
      ),
      4,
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
    text(60, 259, gaugeMeta, numericSize(gaugeMeta, 14, 355), muted) +
    endText(1140, 259, `${number(percent)}%`, 14, palette.text, 700);
  svg += '</g><g transform="translate(0 22)">';
  svg += panel(40, 318, 1120, 42);
  svg += divider(600, 327, 600, 355);
  const serverRank = rank(data.profile.rank);
  const giftedXp = `${number(data.giftedXp)}${XP_KO.xpUnit}`;
  svg +=
    text(60, 348, copy.giftedXp, 18, ink) +
    endText(
      576,
      349,
      giftedXp,
      numericSize(giftedXp, 23, 360),
      palette.text,
      700,
    ) +
    text(624, 348, copy.rank, 18, ink) +
    endText(
      1139,
      351,
      serverRank,
      numericSize(serverRank, 27, 360),
      palette.text,
      700,
    );
  svg += '</g><g transform="translate(0 16)">';
  svg +=
    text(42, 396, copy.lifetime, 20, ink, 700) +
    text(245, 396, `· ${copy.period(data.days)}`, 18, muted) +
    text(
      622,
      396,
      data.gamesDays == null
        ? copy.games
        : XP_KO.gameRecordsPeriodLabel(data.gamesDays),
      20,
      ink,
      700,
    );
  svg += panel(40, 408, 560, 138);
  svg +=
    text(200, 435, copy.messages, 17, muted) +
    text(410, 435, copy.voice, 17, muted) +
    divider(55, 447, 585, 447) +
    divider(55, 492, 585, 492) +
    text(60, 480, copy.lifetimeRow, 18, muted) +
    text(60, 523, copy.periodRow(data.days), 18, muted);
  for (const [x, overall, recent, ownRank] of [
    [
      200,
      number(data.profile.messages),
      number(data.activity.messages),
      data.activity.messageRank,
    ],
    [
      410,
      voiceTime(data.profile.voiceMs),
      voiceTime(data.activity.voiceMs),
      data.activity.voiceRank,
    ],
  ])
    svg +=
      text(x, 480, overall, numericSize(overall, 24, 170), ink, 700) +
      text(x, 514, recent, numericSize(recent, 23, 170), ink, 700) +
      text(
        x,
        536,
        `${copy.rank} ${rank(ownRank)}`,
        numericSize(`${copy.rank} ${rank(ownRank)}`, 16, 170),
        palette.text,
      );

  svg += panel(618, 408, 542, 138);
  svg += divider(889, 408, 889, 546) + divider(618, 481, 1160, 481);
  const game = data.games;
  for (const [x, row, label, value, color] of [
    [638, 433, copy.rounds, number(game.roundCount), ink],
    [909, 433, copy.wagered, xp(game.wageredXp), ink],
    [
      638,
      507,
      copy.net,
      signed(game.netXp, ' XP'),
      game.netXp >= 0 ? '#91e7bf' : '#ff999f',
    ],
    [
      909,
      507,
      copy.rate,
      signed(game.profitRate, '%', 2),
      game.profitRate >= 0 ? '#91e7bf' : '#ff999f',
    ],
  ])
    svg +=
      text(x, row, label, 17, muted) +
      text(x, row + 31, value, numericSize(value, 24, 231), color, 700);

  svg += '</g>';
  if (data.tip) {
    const tipLayout = wrappedLayout(data.tip, 1084, 54, 16.5, 19 / 16.5);
    const tips = tipLayout.lines
      .map((line, index) =>
        text(
          0,
          tipLayout.size * 0.8 + index * tipLayout.lineHeight,
          line,
          tipLayout.size,
          muted,
          400,
        ),
      )
      .join('');
    svg += panel(40, 572, 1120, 66);
    svg += `<g data-profile-tips="" transform="translate(58 580)">${tips}</g>`;
  }
  svg +=
    text(
      150,
      658,
      `${copy.displayTime} · ${copy.timestamp(data.renderedAt)}`,
      13,
      muted,
    ) + endText(1050, 658, copy.footer, 13, muted);
  return (
    svg +
    `<g transform="scale(${frameScale})">${profileTierLight(tier, frameHeight, true, frameWidth)}</g></svg>`
  );
}
