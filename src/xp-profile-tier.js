import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { XP_KO } from './xp-locale-ko.js';

export const PROFILE_TIERS = Object.freeze(
  [
    { id: 'common', color: 0x9ba5b6, edge: '#929daf', second: '#b7c1d0' },
    { id: 'uncommon', color: 0x53c8a9, edge: '#7de2be', second: '#b8f5d7' },
    { id: 'rare', color: 0x55adf5, edge: '#68cfff', second: '#c4eaff' },
    { id: 'epic', color: 0xb189f5, edge: '#c49bff', second: '#f0d7ff' },
    { id: 'legendary', color: 0xe9b24c, edge: '#f2c56b', second: '#fff2bd' },
    { id: 'god', color: 0xe2c8ff, edge: '#fff1be', second: '#c9e6ff' },
  ].map(Object.freeze),
);
const frames = new Map();
let frameBytes = 0;
const glows = new Map(
  PROFILE_TIERS.slice(3).map(({ id }) => [
    id,
    Object.fromEntries(
      ['top', 'middle', 'bottom', 'emblem'].map((part) => [
        part,
        readFileSync(
          new URL(`../assets/profile/tier-${id}-${part}.png`, import.meta.url),
        ).toString('base64'),
      ]),
    ),
  ]),
);
const lightSprites = JSON.parse(
  readFileSync(
    new URL('../assets/profile/tier-lights.json', import.meta.url),
    'utf8',
  ),
).map((sprite) => ({
  ...sprite,
  bytes: readFileSync(
    new URL(`../assets/profile/${sprite.filename}`, import.meta.url),
  ).toString('base64'),
}));
const image = (bytes, x, y, width, height) =>
  `<image x="${x}" y="${y}" width="${width}" height="${height}" preserveAspectRatio="none" xlink:href="data:image/png;base64,${bytes}"/>`;
const star = (x, y, radius, color, opacity = 1) =>
  `<path d="M${x} ${y - radius}l${radius * 0.24} ${radius * 0.76} ${radius * 0.76} ${radius * 0.24}-${radius * 0.76} ${radius * 0.24}-${radius * 0.24} ${radius * 0.76}-${radius * 0.24}-${radius * 0.76}-${radius * 0.76}-${radius * 0.24} ${radius * 0.76}-${radius * 0.24}Z" fill="${color}" opacity="${opacity}"/>`;
const polygon = (sides, radius, rotation = -90) =>
  Array.from({ length: sides }, (_, index) => {
    const angle = ((rotation + (index * 360) / sides) * Math.PI) / 180;
    return `${(Math.cos(angle) * radius).toFixed(2)},${(Math.sin(angle) * radius).toFixed(2)}`;
  }).join(' ');

function corner(tier, x, y, sx, sy) {
  const { edge, second } = PROFILE_TIERS[tier];
  const scale = tier >= 4 ? 0.72 : 1;
  let svg = `<g transform="translate(${x} ${y}) scale(${sx * scale} ${sy * scale})" fill="none" stroke="${edge}" stroke-width="${tier >= 4 ? 3 : 2}">`;
  if (tier === 1)
    svg +=
      '<path d="M0 49V0H49M7 36V7H36" opacity=".8"/><path d="M0 0Q35 3 26 26Q3 35 0 0" fill="#7de2be" fill-opacity=".08"/><path d="M8 8l19 19"/>';
  if (tier === 2)
    svg +=
      '<path d="M0 92V22L22 0H92M8 63V27L27 8H63"/><path d="M7 7h30L7 37Z" fill="#68cfff" fill-opacity=".2"/><path d="M24 24l10-4-4 10-10 4Z" fill="#c4eaff"/>';
  if (tier === 3)
    svg +=
      '<path d="M0 110V29Q0 0 29 0H110M8 84V31Q8 8 31 8H84"/><path d="M0 43Q62 58 43 0M0 30Q44 44 30 0"/><path d="M18 18l14-4-4 14-14 4Z" fill="#c49bff" fill-opacity=".65"/><circle cx="18" cy="18" r="3" fill="#f0d7ff"/>';
  if (tier >= 4)
    svg += `<path d="M0 135V30Q0 0 30 0H135M8 102V35Q8 8 35 8H102M16 79V38Q16 16 38 16H79"/>
      <path d="M4 62Q48 81 62 4M6 48Q40 52 48 6M16 36Q52 32 36 16"/>
      <path d="M3 3l34 7-13 12-2 16L10 24Z" fill="${edge}" fill-opacity=".8"/>
      <path d="M39 0l11 15-11-3-7 12M0 39l15 11-3-11 12-7" fill="${second}" fill-opacity=".8"/>
      <circle cx="26" cy="26" r="3" fill="${second}"/>`;
  if (tier === 5)
    svg += `<path d="M0 155Q22 124 12 99M155 0Q124 22 99 12M29 70Q74 80 70 29"/>
      <path d="M47 47l9-19 6 24 24 6-19 9-9 19-6-24-24-6Z" fill="${second}" fill-opacity=".45"/>`;
  return svg + '</g>';
}

function emblem(tier) {
  const { edge, second } = PROFILE_TIERS[tier];
  let result = `<g transform="translate(744 103)" fill="none" stroke="${edge}" stroke-width="1.5">`;
  if (tier === 0)
    result +=
      '<path d="M0-29l25 15v28L0 29l-25-15v-28Z" opacity=".5"/><path d="M0-16l4 12 12 4-12 4-4 12-4-12-12-4 12-4Z" fill="#929daf" opacity=".22"/>';
  if (tier === 1)
    result +=
      '<path d="M0-41l34 20v40L0 41l-34-22v-40Z" opacity=".65"/><path d="M0 24V-13M0 5Q-32 0-22-21 1-19 0 5M0-4Q28-6 23-28 1-28 0-4" fill="#7de2be" fill-opacity=".12"/><path d="M-32 28l-9-15M32 28l9-15"/>';
  if (tier === 2)
    result +=
      '<path d="M0-58l43 28v49L0 57l-43-38v-49Z" opacity=".48"/><path d="M-27-15L0-33l27 18L0 32Z M-27-15h54M0-33l-11 18L0 32l11-47Z" fill="#68cfff" fill-opacity=".12"/><path d="M-64 0h14M50 0h14M0-72v10M0 64v10"/>';
  if (tier === 3) {
    result += `<circle r="60" opacity=".45"/><circle r="48" stroke-dasharray="3 7" opacity=".8"/>
      <polygon points="${polygon(3, 43)}" opacity=".7"/><polygon points="${polygon(3, 43, 90)}" opacity=".7"/>
      <ellipse rx="74" ry="25" transform="rotate(-24)" opacity=".32"/>`;
    result += star(0, 0, 25, second, 0.5);
  }
  if (tier >= 4) {
    for (const sign of [-1, 1])
      result += `<g transform="scale(${sign} 1)" stroke-width="1.4">
        <path d="M24 8L112-45 91-12 109-21 82 7 104 0 71 24 91 19 51 35 64 34 31 42" fill="${edge}" fill-opacity=".11"/>
        <path d="M33 14L96-30M37 24l47-18M37 33l33-6" opacity=".7"/>
      </g>`;
    result += `<circle r="55" opacity=".55"/><circle r="63" stroke-dasharray="1 9" opacity=".75"/>
      <path d="M-29 9l-7-32 23 14L0-36 13-9 36-23 29 9Z" fill="${edge}" fill-opacity=".24"/>
      <path d="M-26 16h52M-21 24h42"/><path d="M0-24v34M-23-9l7 19M23-9l-7 19"/>`;
  }
  if (tier === 5) {
    result += `<circle r="77" stroke="${second}" opacity=".5"/><ellipse rx="95" ry="29" transform="rotate(-27)" stroke="${second}" opacity=".65"/>
      <ellipse rx="90" ry="24" transform="rotate(27)" opacity=".6"/><path d="M0-87V-70M0 70v17M-86 0h15M71 0h15"/>
      <path d="M-22-66l22-8 22 8" stroke-width="3"/>`;
    result +=
      star(0, -89, 8, second, 0.9) +
      star(-91, 13, 6, edge, 0.8) +
      star(85, -33, 5, second, 0.9);
  }
  return result + '</g>';
}

export function profileTierEmblemSvg(tier) {
  if (!Number.isInteger(tier) || !PROFILE_TIERS[tier])
    throw new RangeError('Unknown profile tier.');
  const [radius, top, bottom] = [
    [40, 34, 34],
    [56, 46, 46],
    [84, 80, 80],
    [84, 66, 66],
    [124, 69, 69],
    [124, 103, 93],
  ][tier];
  const opacity = tier === 0 ? 0.42 : tier === 5 ? 0.95 : 0.8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${744 - radius} ${103 - top} ${radius * 2} ${top + bottom}" aria-hidden="true"><g opacity="${opacity}">${emblem(tier)}</g></svg>`;
}

export function profileTierLight(
  tier,
  height,
  foreground = false,
  width = 900,
) {
  if (tier < 4) return '';
  const layer = foreground ? 'foreground' : 'background';
  return lightSprites
    .filter(
      (sprite) =>
        sprite.tier === PROFILE_TIERS[tier].id && sprite.layer === layer,
    )
    .map((sprite) => {
      const x = sprite.kind === 'primary' ? 744 : 865;
      const y = sprite.kind === 'primary' ? 103 : height - 320;
      const targetX = (sprite.kind === 'primary' ? 763 : 870) + width - 900;
      const targetY = sprite.kind === 'primary' ? 49 : height - 35;
      return `<g data-flare-source="${targetX}-${targetY}" data-flare-layer="${layer}" clip-path="url(#tier-boundary)"><g transform="translate(${targetX} ${targetY}) scale(.4) translate(${-x} ${-y})">${image(sprite.bytes, 0, y + sprite.offsetY, 900, sprite.height)}</g></g>`;
    })
    .join('');
}

export function profileTierFrame(tier, palette, height, width = 900) {
  const key = `${tier}:${height}:${width}:${palette.accent}`;
  if (frames.has(key)) return frames.get(key);
  const { id, edge, second } = PROFILE_TIERS[tier];
  const boundedLayers = height > 2400;
  const clip = boundedLayers ? ' clip-path="url(#tier-boundary)"' : '';
  const outline = `M44 16H${width - 44}L${width - 16} 44V${height - 44}L${width - 44} ${height - 16}H44L16 ${height - 44}V44Z`;
  let result = `<defs>
    <linearGradient id="surface" x2=".8" y2="1"><stop stop-color="${tier >= 4 ? '#1d1723' : palette.panel}"/><stop offset="1" stop-color="#060b14"/></linearGradient>
    <linearGradient id="bar"><stop stop-color="${palette.accent}" stop-opacity=".4"/><stop offset="1" stop-color="${palette.text}"/></linearGradient>
    <linearGradient id="featured"><stop stop-color="${edge}" stop-opacity="${tier === 0 ? '.04' : '.13'}"/><stop offset="1" stop-color="${edge}" stop-opacity=".02"/></linearGradient>
    <linearGradient id="tier-metal" x1="0" y1="0" x2=".8" y2="1"><stop stop-color="${second}"/><stop offset=".25" stop-color="${edge}"/><stop offset=".53" stop-color="${second}"/><stop offset=".76" stop-color="${tier === 5 ? '#b293e8' : edge}"/><stop offset="1" stop-color="${second}"/></linearGradient>
    <radialGradient id="tier-aura"><stop stop-color="${edge}" stop-opacity="${[0.015, 0.07, 0.12, 0.17, 0.24, 0.3][tier]}"/><stop offset="1" stop-color="${edge}" stop-opacity="0"/></radialGradient>
    <radialGradient id="tier-secondary"><stop stop-color="${second}" stop-opacity=".18"/><stop offset="1" stop-color="${second}" stop-opacity="0"/></radialGradient>
    <clipPath id="tier-boundary"><rect x="17" y="17" width="${width - 34}" height="${height - 34}" rx="${tier === 0 ? 6 : 20}"/></clipPath>
    <pattern id="tier-grid" width="42" height="42" patternUnits="userSpaceOnUse"><path d="M42 0H0V42" fill="none" stroke="${edge}" stroke-opacity=".025"/></pattern>
  </defs>
  <rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="${tier === 0 ? 6 : 20}" fill="url(#surface)"/>
  ${boundedLayers ? '' : '<g clip-path="url(#tier-boundary)">'}
  <ellipse cx="${width - 146}" cy="80" rx="${220 + tier * 24}" ry="${220 + tier * 25}" fill="url(#tier-aura)"${clip}/>`;
  if (tier > 0)
    result += boundedLayers
      ? `<rect x="17" y="17" width="${width - 34}" height="${height - 34}" rx="20" fill="url(#tier-grid)"/>`
      : `<rect x="16" y="16" width="${width - 32}" height="${height - 32}" fill="url(#tier-grid)"/>`;
  result += profileTierLight(tier, height, false, width);
  if (tier >= 3)
    result += `<ellipse cx="35" cy="${height * 0.64}" rx="80" ry="380" fill="url(#tier-aura)"${clip}/><ellipse cx="${width - 35}" cy="${height * 0.45}" rx="85" ry="370" fill="url(#tier-aura)"${clip}/>`;
  if (tier === 5)
    result += `<ellipse cx="${width / 2}" cy="-18" rx="480" ry="200" fill="url(#tier-secondary)"${clip}/><ellipse cx="${width / 2}" cy="${height + 5}" rx="400" ry="180" fill="url(#tier-aura)"${clip}/>`;
  if (!boundedLayers) result += '</g>';
  if (tier === 0)
    result += `<rect x="20" y="20" width="${width - 40}" height="${height - 40}" rx="6" fill="none" stroke="${edge}" stroke-opacity=".32"/>`;
  else {
    if (tier >= 3) {
      const glow = glows.get(id);
      result +=
        image(glow.top, 0, 0, width, 96) +
        image(glow.middle, 0, 96, width, height - 192) +
        image(glow.bottom, 0, height - 96, width, 96);
    }
    result += `<path d="${outline}" fill="none" stroke="${tier >= 4 ? 'url(#tier-metal)' : edge}" stroke-opacity=".9" stroke-width="${tier >= 4 ? 2.5 : 1.5}"/>
      <rect x="27" y="27" width="${width - 54}" height="${height - 54}" rx="12" fill="none" stroke="${edge}" stroke-opacity="${tier >= 3 ? 0.4 : 0.18}"/>`;
    for (const [x, y, sx, sy] of [
      [22, 22, 1, 1],
      [width - 22, 22, -1, 1],
      [22, height - 22, 1, -1],
      [width - 22, height - 22, -1, -1],
    ])
      result += corner(tier, x, y, sx, sy);
  }
  if (tier >= 3) {
    for (let y = 265; y < height - 140; y += tier >= 4 ? 132 : 240)
      for (const x of [30, width - 30])
        result += `<path d="M${x} ${y - 35}v22l5 13-5 13-5-13 5-13M${x} ${y + 13}v22" fill="none" stroke="${edge}" stroke-opacity="${tier === 5 ? 0.55 : 0.32}"/>`;
    result += `<g transform="translate(${width / 2} ${height - 22})" fill="none" stroke="${edge}"><path d="M-100 0h64l18-8L0 0l18-8 18 8h64" opacity=".8"/>${star(0, -1, tier === 5 ? 15 : 10, second, 0.95)}</g>`;
  }
  if (tier >= 4)
    result += `<g transform="translate(${(width - 900) / 2} 0)"><path d="M315 17h78l18 11 39-17 39 17 18-11h78M335 25h58l18 11 39-17 39 17 18-11h58" fill="none" stroke="url(#tier-metal)" stroke-width="1.4" opacity=".9"/></g>`;
  if (tier >= 2)
    for (let index = 0; index < tier * 7; index++) {
      const x =
        index % 2
          ? 40 + ((index * 79) % (width - 80))
          : 40 + ((index * 47) % (width - 80));
      const y =
        index < tier * 3
          ? 36 + ((index * 43) % 130)
          : 70 + ((index * 197) % (height - 140));
      if (y > 190 && x > 48 && x < width - 48) continue;
      result += star(
        x,
        y,
        index % 5 === 0 ? 4 : 1.4,
        index % 2 ? edge : second,
        0.5,
      );
    }
  const bytes = Buffer.byteLength(result);
  while (frames.size >= 32 || frameBytes + bytes > 2 * 1024 * 1024) {
    const oldest = frames.keys().next().value;
    frameBytes -= Buffer.byteLength(frames.get(oldest));
    frames.delete(oldest);
  }
  frames.set(key, result);
  frameBytes += bytes;
  return result;
}

export function profileTierHeader(tier, width = 1040) {
  const { id, edge } = PROFILE_TIERS[tier];
  const copy = XP_KO.profileCard;
  let result = `<circle cx="160" cy="54" r="4" fill="#ff657b"/>
    <text x="176" y="63" font-family="JetBrains Mono" font-size="26" font-weight="700" fill="#f3f5ff">${copy.title}</text>
    <text x="390" y="61" fill="#b6bfd4" font-size="16">${copy.subtitle}</text>`;
  if (tier >= 3) result += image(glows.get(id).emblem, width - 201, 27, 87, 62);
  result += `<g transform="translate(${width - 158} 56) scale(.28) translate(-744 -103)" opacity="${tier === 0 ? 0.42 : tier === 5 ? 0.95 : 0.8}">${emblem(tier)}</g>`;
  result += `<text x="${width - 210}" y="61" text-anchor="end" font-family="Cinzel" font-size="22" font-weight="700" fill="${tier >= 4 ? 'url(#tier-metal)' : edge}">${copy.tiers[id]}</text>`;
  return (
    result +
    `<path d="M40 84H${width - 40}" fill="none" stroke="${edge}" stroke-opacity="${tier === 0 ? 0.18 : 0.35}"/>`
  );
}
